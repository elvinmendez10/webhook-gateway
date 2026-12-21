/** Delivery transport port types (WG-026). The live HTTP implementation lives in apps/worker. */
import { Data } from "effect"

export interface SignedHeaders {
	readonly "webhook-id": string
	readonly "webhook-timestamp": string
	readonly "webhook-signature": string
}

export interface DeliveryRequest {
	readonly url: string
	/** Immutable serialized body; sent exactly as signed. */
	readonly body: string
	readonly signedHeaders: SignedHeaders
	/** Optional correlation id for the receiver's logs (no secrets, no payload data). */
	readonly correlationId?: string
}

export type NetworkFailure = "timeout" | "connection" | "tls" | "unknown"

/** What one attempt observed. Never contains response content, response headers or secrets. */
export type TransportResult =
	| {
			readonly _tag: "Response"
			readonly status: number
			/** Raw Retry-After header value, interpreted by the retry policy. */
			readonly retryAfter: string | undefined
			/** Bytes of response body read before stopping (bounded); content is discarded. */
			readonly bodyBytesRead: number
			readonly durationMs: number
	  }
	| { readonly _tag: "LocalError"; readonly reason: "payload_unavailable" | "secret_unavailable"; readonly durationMs: number }
	| { readonly _tag: "NetworkError"; readonly reason: NetworkFailure; readonly durationMs: number }

/** The request was refused before any network I/O (bad/insecure URL). */
export class TransportConfigError extends Data.TaggedError("TransportConfigError")<{
	readonly reason: "invalid_url" | "insecure_url" | "credentials_in_url"
}> {}
