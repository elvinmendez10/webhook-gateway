/**
 * WG-009 (AIR-1843): durable event acceptance and deduplication.
 *
 * One transaction:
 *   insert event … ON CONFLICT (source_id, external_key) DO NOTHING   (never check-then-insert)
 *   new + routable   → also insert the initial `route_event` outbox row        → Accepted
 *   new + quarantined → no work row at all (cannot produce deliveries)          → Quarantined
 *   existing, same raw digest → nothing scheduled again                        → Duplicate
 *   existing, different digest → restricted conflict record, original untouched → Conflict
 *
 * Identity semantics for Resend: the svix-id is the message identity and Svix retries/replays resend the
 * identical body, so the SHA-256 of the verified bytes is the stable digest. Providers without a trustworthy
 * identity need their own strategy (documented with their adapter), not a universal payload-hash deduper.
 * The caller answers 200 only after this commits; any database error is retryable (503).
 */
import { and, eq } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { DatabaseUnavailable } from "@webhook-gateway/contracts"
import { type AcceptEventInput, type AcceptOutcome, EventRepository } from "@webhook-gateway/core"
import { Database, type Db } from "./client.ts"
import * as t from "./schema.ts"

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")

export const acceptEvent = (db: Db, input: AcceptEventInput): Effect.Effect<AcceptOutcome, DatabaseUnavailable> =>
	Effect.tryPromise({
		try: () =>
			db.transaction(async (tx): Promise<AcceptOutcome> => {
				const { source, outcome, payload } = input
				const normalized = outcome._tag === "Normalized" ? outcome.event : undefined
				const quarantined = outcome._tag === "Quarantined" ? outcome.record : undefined
				const inserted = await tx
					.insert(t.events)
					.values({
						sourceId: source.id,
						providerAccountId: source.providerAccountId,
						orgId: source.orgId,
						environment: source.environment,
						externalKey: input.verified.externalKey,
						nativeType: normalized?.providerEventType ?? quarantined?.providerEventType ?? null,
						eventType: normalized?.eventType ?? null,
						occurredAt: normalized?.occurredAt ? new Date(normalized.occurredAt) : null,
						receivedAt: input.receivedAt,
						rawDigest: input.rawDigest,
						normalizedDigest: normalized
							? sha256(JSON.stringify({ eventType: normalized.eventType, occurredAt: normalized.occurredAt, data: normalized.data }))
							: null,
						rawPayload:
							payload._tag === "Inline"
								? Buffer.from(payload.ciphertext.buffer, payload.ciphertext.byteOffset, payload.ciphertext.byteLength)
								: null,
						payloadRef: payload._tag === "File" ? payload.ref : null,
						schemaVersion: (normalized ?? quarantined)!.schemaVersion,
						routingState: normalized ? "pending" : "quarantined",
						quarantineReason: quarantined?.reason ?? null,
					})
					.onConflictDoNothing({ target: [t.events.sourceId, t.events.externalKey] })
					.returning({ id: t.events.id })

				const created = inserted[0]
				if (created) {
					if (!normalized) return { _tag: "Quarantined", eventId: created.id }
					await tx.insert(t.outbox).values({ kind: "route_event", entityId: created.id })
					return { _tag: "Accepted", eventId: created.id }
				}

				const [existing] = await tx
					.select({ id: t.events.id, rawDigest: t.events.rawDigest })
					.from(t.events)
					.where(and(eq(t.events.sourceId, source.id), eq(t.events.externalKey, input.verified.externalKey)))
				if (!existing) throw new Error("event vanished during acceptance")
				if (existing.rawDigest === input.rawDigest) return { _tag: "Duplicate", eventId: existing.id }

				await tx
					.insert(t.eventConflicts)
					.values({ eventId: existing.id, newDigest: input.rawDigest, restrictedPayloadRef: payload._tag === "File" ? payload.ref : null })
					.onConflictDoNothing({ target: [t.eventConflicts.eventId, t.eventConflicts.newDigest] })
				return { _tag: "Conflict", eventId: existing.id }
			}),
		catch: () => new DatabaseUnavailable({ operation: "accept_event" }),
	})

export const eventRepositoryLayer = Layer.effect(
	EventRepository,
	Effect.gen(function* () {
		const { db } = yield* Database
		return { accept: (input) => acceptEvent(db, input) }
	}),
)
