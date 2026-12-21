/**
 * WG-027 acceptance (pure part): deterministic clock test validates delay schedule; 429/503 retry
 * independently; permanent errors terminate. The "no duplicated queue retries" criterion is a property
 * of how the worker uses this policy (settle the queue element after recording the decision) and is
 * covered once WG-025 wires it to PG and the queue.
 */
import { describe, expect, test } from "bun:test"
import { type AttemptResult, classify, decide, DEFAULT_RETRY_POLICY, parseRetryAfter } from "../src/retry-policy.ts"

const T0 = new Date("2026-12-21T13:00:00.000Z")
const noJitter = () => 0.5
const http = (status: number, retryAfter?: string): AttemptResult => ({ _tag: "Response", status, retryAfter })

/** Runs a delivery that keeps failing with `result` and returns each scheduled delay in ms. */
const simulate = (result: AttemptResult, random = noJitter) => {
	const delays: number[] = []
	let now = T0
	for (let attempt = 1; ; attempt++) {
		const decision = decide({ result, attempt, firstAttemptAt: T0, now, random })
		if (decision._tag !== "Retry") return { delays, final: decision, attempts: attempt }
		expect(decision.nextAttempt).toBe(attempt + 1)
		delays.push(decision.dueAt.getTime() - now.getTime())
		now = decision.dueAt
	}
}

describe("WG-027 retry schedule", () => {
	test("deterministic clock: six attempts total, immediate then 15s, 1m, 5m, 30m, 2h, then dead-letter", () => {
		const { delays, final, attempts } = simulate(http(503))
		expect(delays).toEqual([15_000, 60_000, 300_000, 1_800_000, 7_200_000])
		expect(attempts).toBe(6)
		expect(final).toMatchObject({ _tag: "DeadLetter", reason: "retry_budget_exhausted", lastFailure: "http_503", alertOperator: true })
		expect(DEFAULT_RETRY_POLICY.delaysMs[0]).toBe(0) // first attempt is immediate
	})

	test("jitter is bounded to ±10% and deterministic for a given random source", () => {
		const low = simulate(http(503), () => 0).delays
		const high = simulate(http(503), () => 0.999999).delays
		expect(low).toEqual([13_500, 54_000, 270_000, 1_620_000, 6_480_000])
		high.forEach((delay, i) => expect(delay).toBeLessThanOrEqual(Math.round([15_000, 60_000, 300_000, 1_800_000, 7_200_000][i]! * 1.1)))
		expect(simulate(http(503), () => 0.25).delays).toEqual(simulate(http(503), () => 0.25).delays)
	})

	test("429 and 503 each retry on their own", () => {
		for (const status of [429, 503]) {
			const decision = decide({ result: http(status), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })
			expect(decision).toMatchObject({ _tag: "Retry", nextAttempt: 2, reason: `http_${status}` })
		}
	})

	test.each([408, 425, 429, 500, 502, 503, 504])("HTTP %d is retryable", (status) => {
		expect(classify(http(status)).kind).toBe("retryable")
	})

	test.each(["timeout", "connection", "tls", "unknown"] as const)("network %s is retryable", (reason) => {
		expect(classify({ _tag: "NetworkError", reason })).toEqual({ kind: "retryable", reason: `network_${reason}` })
	})
})

describe("WG-027 terminal outcomes", () => {
	test.each([200, 201, 202, 204])("HTTP %d is delivered", (status) => {
		expect(decide({ result: http(status), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })).toEqual({ _tag: "Delivered" })
	})

	test.each([301, 302, 303, 307, 308])("HTTP %d is a terminal configuration error (no redirect)", (status) => {
		expect(decide({ result: http(status), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })).toMatchObject({
			_tag: "DeadLetter",
			reason: "redirect_not_followed",
			alertOperator: true,
		})
	})

	test.each([400, 413, 422])("HTTP %d dead-letters without paging", (status) => {
		expect(decide({ result: http(status), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })).toEqual({
			_tag: "DeadLetter",
			reason: "rejected_by_destination",
			lastFailure: `http_${status}`,
			alertOperator: false,
		})
	})

	test.each([
		[401, "unauthorized"],
		[403, "forbidden"],
	] as const)("HTTP %d pauses the destination and alerts", (status, reason) => {
		expect(decide({ result: http(status), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })).toEqual({
			_tag: "PauseDestination",
			reason,
			alertOperator: true,
		})
	})

	test.each([
		[404, "destination_not_found"],
		[410, "destination_gone"],
	] as const)("HTTP %d dead-letters and alerts the operator", (status, reason) => {
		expect(decide({ result: http(status), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })).toMatchObject({
			_tag: "DeadLetter",
			reason,
			alertOperator: true,
		})
	})

	test("permanent errors terminate even on the first attempt (no retries scheduled)", () => {
		for (const status of [400, 404, 410, 413, 422, 302]) {
			expect(decide({ result: http(status), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })._tag).toBe("DeadLetter")
		}
	})
})

describe("WG-027 Retry-After", () => {
	test("delta-seconds longer than the schedule is honored", () => {
		const decision = decide({ result: http(429, "120"), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })
		expect(decision).toMatchObject({ _tag: "Retry", honoredRetryAfter: true })
		if (decision._tag === "Retry") expect(decision.dueAt.getTime() - T0.getTime()).toBe(120_000)
	})

	test("HTTP-date is honored", () => {
		const at = new Date(T0.getTime() + 10 * 60_000).toUTCString()
		const decision = decide({ result: http(503, at), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })
		if (decision._tag !== "Retry") throw new Error("expected retry")
		expect(decision.dueAt.getTime() - T0.getTime()).toBe(10 * 60_000)
	})

	test("a shorter Retry-After never shortens the schedule", () => {
		const decision = decide({ result: http(429, "1"), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })
		if (decision._tag !== "Retry") throw new Error("expected retry")
		expect(decision.honoredRetryAfter).toBe(false)
		expect(decision.dueAt.getTime() - T0.getTime()).toBe(15_000)
	})

	test("an excessive Retry-After is capped", () => {
		const decision = decide({ result: http(429, String(10 * 24 * 3600)), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })
		if (decision._tag !== "Retry") throw new Error("expected retry")
		expect(decision.dueAt.getTime() - T0.getTime()).toBe(DEFAULT_RETRY_POLICY.maxRetryAfterMs)
	})

	test("malformed, negative and past values are ignored", () => {
		expect(parseRetryAfter("soon", T0)).toBeUndefined()
		expect(parseRetryAfter("-5", T0)).toBeUndefined()
		expect(parseRetryAfter(new Date(T0.getTime() - 1000).toUTCString(), T0)).toBeUndefined()
		expect(parseRetryAfter(undefined, T0)).toBeUndefined()
		expect(parseRetryAfter(" 30 ", T0)).toBe(30_000)
	})

	test("nothing is scheduled past the max age budget", () => {
		const firstAttemptAt = new Date(T0.getTime() - 23.5 * 3600_000)
		const decision = decide({ result: http(503, "3600"), attempt: 2, firstAttemptAt, now: T0, random: noJitter })
		expect(decision).toMatchObject({ _tag: "DeadLetter", reason: "max_age_exceeded", alertOperator: true })
	})

	test("dead-letter records are payload-free", () => {
		const decision = decide({ result: http(400), attempt: 1, firstAttemptAt: T0, now: T0, random: noJitter })
		expect(JSON.stringify(decision)).toBe(
			'{"_tag":"DeadLetter","reason":"rejected_by_destination","lastFailure":"http_400","alertOperator":false}',
		)
	})
})
