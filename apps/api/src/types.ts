import type { ProviderRegistry } from "@webhook-gateway/core"
import type { LogSink } from "./logging.ts"

/** Hono environment: the caller address comes from Bun.serve via bindings; requestId from middleware. */
export interface ApiEnv {
	Bindings: { readonly remoteAddress?: string | undefined }
	Variables: { readonly requestId: string }
}

export type CheckStatus = "up" | "down"

/** Health probes are injected so listeners can be tested without real infrastructure. */
export interface HealthProbes {
	/** PostgreSQL reachable AND every migration applied. Required for durable ingress. */
	readonly database: () => Promise<CheckStatus>
	/** Payload storage writable. Required for durable ingress. */
	readonly payloadStore: () => Promise<CheckStatus>
	/** Reported as degradation only: ingress keeps accepting work while Redis is down. */
	readonly redis: () => Promise<CheckStatus>
}

/** Raw provider request handed to the ingress pipeline (WG-013). The body is never parsed here. */
export interface IngressRequest {
	readonly provider: string
	readonly sourcePublicId: string
	readonly requestId: string
	readonly headers: Headers
	readonly body: Uint8Array
	readonly receivedAt: Date
}

export type IngressHandler = (request: IngressRequest) => Promise<Response>

export interface PublicAppDeps {
	readonly registry: ProviderRegistry["Service"]
	readonly ingress: IngressHandler
	readonly probes: HealthProbes
	readonly log?: LogSink
	/** Optional app-facing API (WG-016), mounted at /v1 with its own app-key authentication. */
	readonly appApi?: { readonly fetch: (request: Request, ...rest: never[]) => Response | Promise<Response> }
}
