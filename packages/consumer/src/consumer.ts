/**
 * WG-030 (AIR-1863) receiving helper: verify → decode → dispatch to a typed handler → answer the gateway.
 *
 * Status codes are chosen for the gateway's retry policy (WG-027):
 *   2xx  processed, duplicate, or ignored (unknown type with policy "ignore") → delivered, no retry
 *   400  authentic but malformed body → dead-lettered (retrying the same bytes cannot help)
 *   401  missing/invalid signature or stale timestamp → the gateway pauses the destination and alerts
 *   413  body over the configured limit → dead-lettered
 *   422  unknown type with policy "reject" → dead-lettered, visible to operators
 *   500  handler failure → retried with backoff (your transaction rolled back, so the retry is safe)
 */
import { type DedupeStore, type RunOnceResult } from "./dedupe.ts"
import { type GatewayEvent, MalformedEventError } from "./event.ts"
import type { KnownEvents } from "./resend.ts"
import { type HeaderSource, InvalidSignatureError, makeVerifier, type VerifiedDelivery } from "./verify.ts"

export interface HandlerContext<Tx> {
	readonly deliveryId: string
	readonly signedAt: Date
	/** Your transaction (from the dedupe store): do every state change of this delivery through it. */
	readonly tx: Tx
}

/**
 * A handler for one event type. Declared through a method signature so handlers typed for a specific event
 * (e.g. ResendEmailEvent) fit the per-type map while each entry stays fully typed.
 */
export type Handler<Data, Tx, Type extends string = string> = {
	handle(event: GatewayEvent<Data, Type>, context: HandlerContext<Tx>): unknown
}["handle"]

export type Handlers<Tx> = { readonly [K in keyof KnownEvents & string]?: Handler<KnownEvents[K], Tx, K> } & {
	// oxlint-disable-next-line typescript/no-explicit-any -- any other event type, untyped data
	readonly [type: string]: Handler<any, Tx> | undefined
}

export type DedupeKey = "delivery" | "event" | ((delivery: VerifiedDelivery) => string)

export interface ConsumerOptions<Tx> {
	/** Subscription signing secrets (`whsec_…`): current first, previous during rotation. */
	readonly secrets: ReadonlyArray<string>
	/** One handler per event type; `"*"` catches every type without its own handler. */
	readonly handlers: Handlers<Tx>
	/** Explicit policy for event types without a handler (and no `"*"`). */
	readonly unknownEvents: "ignore" | "reject"
	/**
	 * Transactional deduplication (strongly recommended). Without it, a lost acknowledgement makes your
	 * handler run twice for the same delivery.
	 */
	readonly dedupe?: DedupeStore<Tx>
	/**
	 * What counts as "the same":
	 * - "delivery" (default): one delivery id (`webhook-id`), stable across retries and replays;
	 * - "event": one gateway event id, for an application that subscribes several endpoints to the same
	 *   events but wants the business effect once;
	 * - a function for business-level keys (e.g. `email:${data.email_id}:${type}`).
	 */
	readonly dedupeKey?: DedupeKey
	/** Largest accepted body. Default 1 MiB. */
	readonly maxBodyBytes?: number
	/** Called with ids and outcome only (never bodies or secrets), e.g. for logging. */
	readonly onOutcome?: (outcome: ConsumerOutcome) => void
}

export type ConsumerOutcome = {
	readonly status: number
	readonly outcome: "processed" | "duplicate" | "ignored" | "rejected" | "invalid_signature" | "malformed" | "too_large" | "failed"
	readonly deliveryId?: string
	readonly eventId?: string
	readonly type?: string
	/** Present on "failed": the handler's error, for your own logging (never sent back to the gateway). */
	readonly error?: unknown
}

const keyFor = (strategy: DedupeKey, delivery: VerifiedDelivery) =>
	typeof strategy === "function"
		? strategy(delivery)
		: strategy === "event"
			? `event:${delivery.event.id}`
			: `delivery:${delivery.deliveryId}`

export const createConsumer = <Tx = undefined>(options: ConsumerOptions<Tx>) => {
	const verify = makeVerifier(options.secrets)
	const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024
	const strategy = options.dedupeKey ?? "delivery"

	const finish = (outcome: ConsumerOutcome) => {
		options.onOutcome?.(outcome)
		return outcome
	}

	/** Framework-neutral entry point: raw body text + headers in, status + outcome out. */
	const process = async (body: string, headers: HeaderSource): Promise<ConsumerOutcome> => {
		if (new TextEncoder().encode(body).byteLength > maxBodyBytes) return finish({ status: 413, outcome: "too_large" })
		let delivery: VerifiedDelivery
		try {
			delivery = verify(body, headers)
		} catch (error) {
			if (error instanceof MalformedEventError) return finish({ status: 400, outcome: "malformed" })
			if (error instanceof InvalidSignatureError) return finish({ status: 401, outcome: "invalid_signature" })
			throw error
		}
		const ids = { deliveryId: delivery.deliveryId, eventId: delivery.event.id, type: delivery.event.type }
		const handler = options.handlers[delivery.event.type] ?? options.handlers["*"]
		if (!handler) {
			return finish(
				options.unknownEvents === "ignore" ? { status: 204, outcome: "ignored", ...ids } : { status: 422, outcome: "rejected", ...ids },
			)
		}
		const run = (tx: Tx) => Promise.resolve(handler(delivery.event, { deliveryId: delivery.deliveryId, signedAt: delivery.signedAt, tx }))
		try {
			const result: RunOnceResult<unknown> = options.dedupe
				? await options.dedupe.runOnce(keyFor(strategy, delivery), run)
				: { duplicate: false, result: await run(undefined as Tx) }
			return finish({ status: result.duplicate ? 200 : 204, outcome: result.duplicate ? "duplicate" : "processed", ...ids })
		} catch (error) {
			return finish({ status: 500, outcome: "failed", ...ids, error })
		}
	}

	/** Fetch-API entry point (Bun.serve, Hono `c.req.raw`, Deno, Workers). */
	const handle = async (request: Request): Promise<Response> => {
		if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
		const declared = Number(request.headers.get("content-length") ?? 0)
		if (declared > maxBodyBytes) return new Response(null, { status: finish({ status: 413, outcome: "too_large" }).status })
		const outcome = await process(await request.text(), request.headers)
		return new Response(null, { status: outcome.status })
	}

	return { handle, process, verify }
}
