/**
 * WG-026 (AIR-1860): live HTTP DeliveryTransport for one delivery attempt.
 *
 * Guarantees:
 * - HTTPS only (plain HTTP only when explicitly allowed, for local fixture receivers).
 * - No credentials in URLs; redirects are never followed (3xx goes back to the retry policy).
 * - Bounded time (default 10s for the whole exchange) and bounded response read (default 4 KiB).
 * - Response content and headers are never returned or logged; only status, Retry-After and byte count.
 * - Effect interruption aborts the in-flight request (AbortSignal).
 * - Success is decided by the caller from an observed 2xx status only.
 *
 * Approved-destination and active-secret checks happen in the WG-025 delivery flow right before calling
 * this, using PostgreSQL state for the attempt.
 */
import { Duration, Effect, Layer, Option } from "effect"
import {
	type DeliveryRequest,
	DeliveryTransport,
	type NetworkFailure,
	TransportConfigError,
	type TransportResult,
} from "@webhook-gateway/core"

export interface HttpTransportOptions {
	readonly timeout?: Duration.Input
	readonly maxResponseBytes?: number
	/** Only for local development/test receivers. Never enable in production config. */
	readonly allowInsecureHttp?: boolean
}

export const USER_AGENT = "webhook-gateway/0.1"

const validateUrl = (raw: string, allowInsecureHttp: boolean): Effect.Effect<URL, TransportConfigError> =>
	Effect.suspend(() => {
		let url: URL
		try {
			url = new URL(raw)
		} catch {
			return Effect.fail(new TransportConfigError({ reason: "invalid_url" }))
		}
		if (url.username || url.password) return Effect.fail(new TransportConfigError({ reason: "credentials_in_url" }))
		if (url.protocol === "https:") return Effect.succeed(url)
		if (url.protocol === "http:" && allowInsecureHttp) return Effect.succeed(url)
		return Effect.fail(new TransportConfigError({ reason: "insecure_url" }))
	})

const classifyNetworkError = (error: unknown): NetworkFailure => {
	const text = `${(error as { code?: unknown })?.code ?? ""} ${(error as Error)?.message ?? ""}`.toUpperCase()
	if (text.includes("TIMEOUT") || text.includes("ABORT")) return "timeout"
	if (/CERT|TLS|SSL|SELF_SIGNED|HOSTNAME/.test(text)) return "tls"
	if (
		/ECONNREFUSED|CONNECTIONREFUSED|ECONNRESET|CONNECTIONCLOSED|ENOTFOUND|EAI_AGAIN|FAILED TO OPEN SOCKET|UNABLE TO CONNECT|EHOSTUNREACH|ENETUNREACH|SOCKET/.test(
			text,
		)
	) {
		return "connection"
	}
	return "unknown"
}

/** Reads at most `limit` bytes, then cancels the stream. Content is discarded. */
const drainBounded = async (response: Response, limit: number): Promise<number> => {
	if (!response.body) return 0
	const reader = response.body.getReader()
	let total = 0
	try {
		while (total < limit) {
			// Stream chunks must be read in order; there is nothing to parallelize.
			// oxlint-disable-next-line no-await-in-loop
			const { done, value } = await reader.read()
			if (done) break
			total += value.byteLength
		}
	} finally {
		await reader.cancel().catch(() => undefined)
	}
	return Math.min(total, limit)
}

export const sendWebhook = (
	request: DeliveryRequest,
	options: HttpTransportOptions = {},
): Effect.Effect<TransportResult, TransportConfigError> =>
	Effect.gen(function* () {
		const url = yield* validateUrl(request.url, options.allowInsecureHttp ?? false)
		const limit = options.maxResponseBytes ?? 4096
		const timeout = options.timeout ?? Duration.seconds(10)
		const startedAt = performance.now()
		const elapsed = () => Math.round(performance.now() - startedAt)

		const headers: Record<string, string> = { "content-type": "application/json", "user-agent": USER_AGENT, ...request.signedHeaders }
		if (request.correlationId) headers["x-gateway-correlation-id"] = request.correlationId

		const exchange = Effect.tryPromise({
			try: async (signal): Promise<TransportResult> => {
				const response = await fetch(url, { method: "POST", headers, body: request.body, redirect: "manual", signal, credentials: "omit" })
				const bodyBytesRead = await drainBounded(response, limit)
				return {
					_tag: "Response",
					status: response.status,
					retryAfter: response.headers.get("retry-after") ?? undefined,
					bodyBytesRead,
					durationMs: elapsed(),
				}
			},
			catch: (error) => error,
		})

		return yield* exchange.pipe(
			Effect.timeoutOption(timeout),
			Effect.map(Option.getOrElse((): TransportResult => ({ _tag: "NetworkError", reason: "timeout", durationMs: elapsed() }))),
			Effect.catch((error) =>
				Effect.succeed<TransportResult>({ _tag: "NetworkError", reason: classifyNetworkError(error), durationMs: elapsed() }),
			),
		)
	})

export const httpDeliveryTransportLayer = (options: HttpTransportOptions = {}) =>
	Layer.succeed(DeliveryTransport, { send: (request) => sendWebhook(request, options) })
