/**
 * WG-027 (AIR-1862): pure retry and dead-letter policy. No I/O, no clock, no randomness of its own: all injected.
 *
 * The worker records each attempt and this decision in PostgreSQL (due_at + new outbox row in one
 * transaction), then SETTLES the queue element successfully. The PersistedQueue library's own retries
 * are reserved for infrastructure failures, so domain HTTP retries are never duplicated (WG-020 finding 9).
 */
import type { TransportResult } from "./delivery.ts"

/** Result of one attempt as the policy sees it (TransportResult minus timing details). */
export type AttemptResult =
	| { readonly _tag: "Response"; readonly status: number; readonly retryAfter?: string | undefined }
	| Extract<TransportResult, { _tag: "LocalError" }>
	| { readonly _tag: "NetworkError"; readonly reason: "timeout" | "connection" | "tls" | "unknown" }

export const fromTransport = (result: TransportResult): AttemptResult =>
	result._tag === "Response" ? { _tag: "Response", status: result.status, retryAfter: result.retryAfter } : result

export type Classification =
	| { readonly kind: "delivered" }
	| { readonly kind: "retryable"; readonly reason: string }
	| { readonly kind: "dead_letter"; readonly reason: TerminalReason; readonly alertOperator: boolean }
	| { readonly kind: "pause_destination"; readonly reason: "unauthorized" | "forbidden" }

export type TerminalReason =
	| "redirect_not_followed"
	| "rejected_by_destination"
	| "destination_not_found"
	| "destination_gone"
	| "retry_budget_exhausted"
	| "max_age_exceeded"

/** The WG-027 status table. */
export const classify = (result: AttemptResult): Classification => {
	if (result._tag === "LocalError") return { kind: "retryable", reason: result.reason }
	if (result._tag === "NetworkError") return { kind: "retryable", reason: `network_${result.reason}` }
	const { status } = result
	if (status >= 200 && status < 300) return { kind: "delivered" }
	if (status === 408 || status === 425 || status === 429 || (status >= 500 && status < 600)) {
		return { kind: "retryable", reason: `http_${status}` }
	}
	if (status >= 300 && status < 400) return { kind: "dead_letter", reason: "redirect_not_followed", alertOperator: true }
	if (status === 401) return { kind: "pause_destination", reason: "unauthorized" }
	if (status === 403) return { kind: "pause_destination", reason: "forbidden" }
	if (status === 404) return { kind: "dead_letter", reason: "destination_not_found", alertOperator: true }
	if (status === 410) return { kind: "dead_letter", reason: "destination_gone", alertOperator: true }
	// 400, 413, 422 per the table, and every other 4xx (assumed permanent: retrying the same bytes cannot help).
	// Anything outside 2xx-5xx is unexpected from fetch; treated as permanent too.
	return { kind: "dead_letter", reason: "rejected_by_destination", alertOperator: false }
}

export interface RetryPolicyConfig {
	/**
	 * Delay before each attempt, indexed by attempt number - 1. Length = total attempts.
	 * Default: six attempts, immediately and then after 15s, 1m, 5m, 30m and 2h.
	 */
	readonly delaysMs: ReadonlyArray<number>
	/** Bounded jitter as a fraction of the delay, applied symmetrically (0.1 = ±10%). */
	readonly jitterRatio: number
	/** Largest Retry-After we honor; longer values are capped to this. */
	readonly maxRetryAfterMs: number
	/** Whole-delivery age budget measured from the first attempt; nothing is scheduled past it. */
	readonly maxAgeMs: number
}

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

export const DEFAULT_RETRY_POLICY: RetryPolicyConfig = {
	delaysMs: [0, 15 * SECOND, 1 * MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR],
	jitterRatio: 0.1,
	maxRetryAfterMs: 2 * HOUR,
	maxAgeMs: 24 * HOUR,
}

export type Decision =
	| { readonly _tag: "Delivered" }
	| {
			readonly _tag: "Retry"
			readonly nextAttempt: number
			readonly dueAt: Date
			readonly reason: string
			readonly honoredRetryAfter: boolean
	  }
	| { readonly _tag: "DeadLetter"; readonly reason: TerminalReason; readonly lastFailure: string; readonly alertOperator: boolean }
	| { readonly _tag: "PauseDestination"; readonly reason: "unauthorized" | "forbidden"; readonly alertOperator: true }

export interface DecideInput {
	readonly result: AttemptResult
	/** 1-based number of the attempt that just finished. */
	readonly attempt: number
	readonly firstAttemptAt: Date
	readonly now: Date
	/** Uniform [0, 1). Injected so tests are deterministic. */
	readonly random: () => number
	readonly config?: RetryPolicyConfig
}

/**
 * Parses Retry-After (delta-seconds or HTTP-date) into a delay from `now`.
 * Returns undefined for absent, malformed, negative or past values.
 */
export const parseRetryAfter = (value: string | undefined, now: Date): number | undefined => {
	if (value === undefined) return undefined
	const trimmed = value.trim()
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number(trimmed)
		return Number.isSafeInteger(seconds) ? seconds * SECOND : undefined
	}
	const at = Date.parse(trimmed)
	if (Number.isNaN(at)) return undefined
	const delay = at - now.getTime()
	return delay > 0 ? delay : undefined
}

export const decide = (input: DecideInput): Decision => {
	const config = input.config ?? DEFAULT_RETRY_POLICY
	const classification = classify(input.result)
	switch (classification.kind) {
		case "delivered":
			return { _tag: "Delivered" }
		case "pause_destination":
			return { _tag: "PauseDestination", reason: classification.reason, alertOperator: true }
		case "dead_letter":
			return {
				_tag: "DeadLetter",
				reason: classification.reason,
				lastFailure: describe(input.result),
				alertOperator: classification.alertOperator,
			}
		case "retryable": {
			const nextAttempt = input.attempt + 1
			const baseDelay = config.delaysMs[nextAttempt - 1]
			if (baseDelay === undefined) {
				return { _tag: "DeadLetter", reason: "retry_budget_exhausted", lastFailure: classification.reason, alertOperator: true }
			}
			const r = Math.min(Math.max(input.random(), 0), 1)
			const jittered = Math.max(0, Math.round(baseDelay * (1 + config.jitterRatio * (2 * r - 1))))
			const retryAfter = input.result._tag === "Response" ? parseRetryAfter(input.result.retryAfter, input.now) : undefined
			const honoredRetryAfter = retryAfter !== undefined && retryAfter > jittered
			const delay = honoredRetryAfter ? Math.min(retryAfter, config.maxRetryAfterMs) : jittered
			const dueAt = new Date(input.now.getTime() + delay)
			if (dueAt.getTime() - input.firstAttemptAt.getTime() > config.maxAgeMs) {
				return { _tag: "DeadLetter", reason: "max_age_exceeded", lastFailure: classification.reason, alertOperator: true }
			}
			return { _tag: "Retry", nextAttempt, dueAt, reason: classification.reason, honoredRetryAfter }
		}
	}
}

/** Payload-free description for attempt history and dead-letter records (spec invariant 10). */
const describe = (result: AttemptResult): string =>
	result._tag === "LocalError" ? result.reason : result._tag === "Response" ? `http_${result.status}` : `network_${result.reason}`
