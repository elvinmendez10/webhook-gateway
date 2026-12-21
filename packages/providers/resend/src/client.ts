/**
 * Minimal Resend sending client for the gateway's optional send wrapper (WG-016).
 *
 * Always sends an Idempotency-Key (Resend keeps it 24h): retrying the same key with the same body returns
 * the original email id without sending again, which makes uncertain outcomes safe to retry.
 * Outcomes:
 *   Sent       → provider accepted; ids are authoritative (trusted binding)
 *   Rejected   → 4xx validation/auth problem: nothing was sent
 *   Conflict   → 409 (same key + different body, or the original request is still running)
 *   Uncertain  → timeout / network / 5xx: the email MAY have been sent; retry with the SAME key or reconcile
 * Never logs or returns request bodies or the API key.
 */
import { Effect } from "effect"

export const RESEND_API_BASE = "https://api.resend.com"
/** Resend keeps idempotency keys for 24 hours; after that a re-send could duplicate an email. */
export const RESEND_IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000

export interface ResendEmail {
	readonly from: string
	readonly to: string | ReadonlyArray<string>
	readonly subject: string
	readonly [field: string]: unknown
}

export type ResendSendOutcome<A> =
	| { readonly _tag: "Sent"; readonly value: A }
	| { readonly _tag: "Rejected"; readonly status: number; readonly name: string | undefined }
	| { readonly _tag: "Conflict"; readonly name: string | undefined }
	| { readonly _tag: "Uncertain"; readonly reason: string }

export interface ResendClientOptions {
	readonly apiKey: string
	readonly baseUrl?: string
	readonly timeoutMs?: number
}

const call = <A>(
	options: ResendClientOptions,
	path: string,
	body: unknown,
	idempotencyKey: string,
	parse: (json: unknown) => A | undefined,
) =>
	Effect.promise(async (): Promise<ResendSendOutcome<A>> => {
		let response: Response
		try {
			response = await fetch(`${options.baseUrl ?? RESEND_API_BASE}${path}`, {
				method: "POST",
				headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json", "idempotency-key": idempotencyKey },
				body: JSON.stringify(body),
				redirect: "manual",
				signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
			})
		} catch (error) {
			return { _tag: "Uncertain", reason: (error as Error)?.name === "TimeoutError" ? "timeout" : "network" }
		}
		const json = (await response.json().catch(() => undefined)) as { name?: string } | undefined
		if (response.ok) {
			const value = parse(json)
			return value === undefined ? { _tag: "Uncertain", reason: "unparseable_response" } : { _tag: "Sent", value }
		}
		if (response.status === 409) return { _tag: "Conflict", name: json?.name }
		if (response.status >= 500 || response.status === 429) return { _tag: "Uncertain", reason: `http_${response.status}` }
		return { _tag: "Rejected", status: response.status, name: json?.name }
	})

export const sendResendEmail = (options: ResendClientOptions, email: ResendEmail, idempotencyKey: string) =>
	call(options, "/emails", email, idempotencyKey, (json) => {
		const id = (json as { id?: unknown } | undefined)?.id
		return typeof id === "string" && id.length > 0 ? id : undefined
	})

export const sendResendBatch = (options: ResendClientOptions, emails: ReadonlyArray<ResendEmail>, idempotencyKey: string) =>
	call(options, "/emails/batch", emails, idempotencyKey, (json) => {
		const data = (json as { data?: unknown } | undefined)?.data
		if (!Array.isArray(data) || data.length !== emails.length) return undefined
		const ids = data.map((entry) => (entry as { id?: unknown })?.id)
		return ids.every((id): id is string => typeof id === "string" && id.length > 0) ? ids : undefined
	})
