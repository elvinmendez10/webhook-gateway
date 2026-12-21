/**
 * WG-016 (AIR-1857): app-facing API, mounted at /v1 on the public listener (apps such as agt-engine run on
 * external platforms and cannot reach the private management listener).
 *
 *   POST /v1/send-intents          → correlation token + `gw_ct` tag for an app that sends through Resend itself
 *   POST /v1/resend/emails         → the gateway sends for the app and binds the email id (trusted binding)
 *   POST /v1/resend/emails/batch   → up to 100 emails, one intent + binding per email
 *
 * Every request needs `Authorization: Bearer gwk_…` (an application key). The app, organization and
 * environment come from the key, never from the body. Idempotency keys are scoped per application.
 * Sends use Resend's Idempotency-Key, so an uncertain outcome can be retried with the same key for 23h;
 * after that the gateway refuses to re-send (reconcile instead of risking a duplicate email).
 */
import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { Effect, Option, Schema } from "effect"
import { bindTrustedSendResponse, createSendIntent, type TokenIssuer } from "@webhook-gateway/core"
import {
	type AppPrincipal,
	type Db,
	findAccountForApp,
	loadIntent,
	makeOwnershipStore,
	setIntentState,
	verifyAppKey,
} from "@webhook-gateway/db"
import {
	buildSendTags,
	CORRELATION_TAG,
	RESEND_IDEMPOTENCY_WINDOW_MS,
	type ResendEmail,
	type ResendTag,
	sendResendBatch,
	sendResendEmail,
} from "@webhook-gateway/provider-resend"

export interface AppApiDeps {
	readonly db: Db
	readonly issuer: TokenIssuer
	/** Resolves a SecretStore reference (provider API keys). Values are never logged or returned. */
	readonly resolveSecret: (ref: string) => Promise<ReadonlyArray<string>>
	readonly resendBaseUrl?: string
	readonly now?: () => Date
}

interface AppApiEnv {
	Variables: { readonly principal: AppPrincipal }
}

const IdempotencyKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._:/-]{1,200}$/))
const Tag = Schema.Struct({ name: Schema.String, value: Schema.String })
/** Required Resend fields are validated; any other Resend field (html, text, reply_to, …) passes through. */
const Email = Schema.StructWithRest(
	Schema.Struct({
		from: Schema.String.check(Schema.isMinLength(3)),
		to: Schema.Union([Schema.String, Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(50))]),
		subject: Schema.String,
		tags: Schema.optionalKey(Schema.Array(Tag)),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
)
type EmailInput = typeof Email.Type
const IntentRequest = Schema.Struct({
	provider: Schema.Literal("resend"),
	idempotencyKey: IdempotencyKey,
	account: Schema.optionalKey(Schema.String),
})
const SendRequest = Schema.Struct({ idempotencyKey: IdempotencyKey, account: Schema.optionalKey(Schema.String), email: Email })
const BatchRequest = Schema.Struct({
	idempotencyKey: IdempotencyKey,
	account: Schema.optionalKey(Schema.String),
	emails: Schema.Array(Email).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
})

const json = (status: number, body: Record<string, unknown>) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const decode = async <S extends Schema.ConstraintDecoder<unknown>>(schema: S, request: Request): Promise<S["Type"] | Response> => {
	const raw = await request.json().catch(() => undefined)
	const result = Schema.decodeUnknownResult(schema)(raw)
	return result._tag === "Success" ? result.success : json(400, { error: "invalid_request" })
}

const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect)

export const makeAppApi = (deps: AppApiDeps) => {
	const app = new Hono<AppApiEnv>()
	const now = deps.now ?? (() => new Date())
	const store = makeOwnershipStore(deps.db)

	app.use("*", bodyLimit({ maxSize: 1024 * 1024, onError: () => json(413, { error: "payload_too_large" }) }))
	app.use("*", async (c, next) => {
		const header = c.req.header("authorization") ?? ""
		const key = header.startsWith("Bearer ") ? header.slice(7).trim() : ""
		const principal = key ? await run(verifyAppKey(deps.db, key)).catch(() => undefined) : Option.none()
		if (principal === undefined) return json(503, { error: "temporarily_unavailable" })
		if (Option.isNone(principal)) return json(401, { error: "unauthorized" })
		c.set("principal", principal.value)
		await next()
	})
	app.onError(() => json(503, { error: "temporarily_unavailable" }))

	/** Resolves the provider account in the key's own organization + environment. */
	const account = async (principal: AppPrincipal, accountRef: string | undefined) => {
		const found = await run(findAccountForApp(deps.db, { principal, provider: "resend", accountRef }))
		if (found._tag === "NotFound") return json(404, { error: "account_not_found" })
		if (found._tag === "Ambiguous") return json(409, { error: "account_ambiguous", hint: "pass `account`" })
		return found
	}

	const intentFor = (principal: AppPrincipal, accountId: string, idempotencyKey: string) =>
		run(
			createSendIntent(store, deps.issuer, {
				appId: principal.appId,
				environment: principal.environment,
				accountId,
				idempotencyKey,
				now: now(),
				newIntentId: () => Bun.randomUUIDv7(),
			}),
		)

	app.post("/send-intents", async (c) => {
		const body = await decode(IntentRequest, c.req.raw)
		if (body instanceof Response) return body
		const principal = c.get("principal")
		const found = await account(principal, body.account)
		if (found instanceof Response) return found
		const issued = await intentFor(principal, found.accountId, body.idempotencyKey)
		return json(issued.created ? 201 : 200, {
			intentId: issued.intentId,
			correlationToken: issued.token,
			tag: { name: CORRELATION_TAG, value: issued.token },
		})
	})

	/** Shared single/batch send flow over already-created intents. */
	const send = async (
		principal: AppPrincipal,
		found: { readonly accountId: string; readonly apiKeyRef: string | null },
		items: ReadonlyArray<{ readonly intentId: string; readonly token: string; readonly email: EmailInput }>,
		providerKey: string,
		batch: boolean,
	): Promise<Response> => {
		const states = await Promise.all(items.map((item) => run(loadIntent(deps.db, item.intentId))))
		const rows = states.map((s) => Option.getOrUndefined(s)!)
		if (rows.every((r) => r.state === "bound")) {
			return json(200, {
				status: "already_sent",
				items: items.map((item, i) => ({ intentId: item.intentId, emailId: rows[i]!.providerEmailId })),
			})
		}
		if (rows.some((r) => r.state === "bound")) return json(409, { error: "partial_batch_state" })
		if (rows.some((r) => r.state === "failed")) return json(422, { error: "previously_rejected" })
		if (
			rows.some(
				(r) =>
					r.state === "expired" ||
					(r.state !== "created" && now().getTime() - r.createdAt.getTime() > RESEND_IDEMPOTENCY_WINDOW_MS - 3600_000),
			)
		) {
			await Promise.all(items.map((item) => run(setIntentState(deps.db, { intentId: item.intentId, state: "expired" }))))
			return json(409, {
				error: "reconcile_required",
				hint: "the provider idempotency window has passed; check the provider before sending again",
			})
		}
		if (!found.apiKeyRef) return json(409, { error: "sending_not_configured" })

		const emails: ResendEmail[] = []
		for (const item of items) {
			// oxlint-disable-next-line no-await-in-loop -- ordered per-email intents/bindings; each must succeed before the next
			const tags = await run(Effect.result(buildSendTags((item.email.tags ?? []) as ReadonlyArray<ResendTag>, item.token)))
			if (tags._tag === "Failure") return json(400, { error: "invalid_tags", reason: tags.failure.reason })
			emails.push({ ...item.email, tags: [...tags.success] } as ResendEmail)
		}
		const apiKey = (await deps.resolveSecret(found.apiKeyRef).catch(() => []))[0]
		if (!apiKey) return json(503, { error: "temporarily_unavailable" })

		await Promise.all(items.map((item) => run(setIntentState(deps.db, { intentId: item.intentId, state: "sending" }))))
		const client = { apiKey, ...(deps.resendBaseUrl ? { baseUrl: deps.resendBaseUrl } : {}) }
		const outcome = batch
			? await run(sendResendBatch(client, emails, providerKey))
			: await run(sendResendEmail(client, emails[0]!, providerKey)).then((o) => (o._tag === "Sent" ? { ...o, value: [o.value] } : o))

		switch (outcome._tag) {
			case "Sent": {
				const results = []
				for (const [i, item] of items.entries()) {
					const emailId = outcome.value[i]!
					// oxlint-disable-next-line no-await-in-loop -- ordered per-email bindings; each must succeed before the next
					const bound = await run(
						bindTrustedSendResponse(store, {
							appId: principal.appId,
							intentId: item.intentId,
							resourceKind: "email",
							externalId: emailId,
							now: now(),
						}),
					)
					if (bound._tag === "Conflict") return json(409, { error: "binding_conflict" })
					// oxlint-disable-next-line no-await-in-loop -- ordered per-email intents/bindings; each must succeed before the next
					await run(setIntentState(deps.db, { intentId: item.intentId, state: "bound", providerEmailId: emailId }))
					results.push({ intentId: item.intentId, emailId })
				}
				return json(200, { status: "sent", items: results })
			}
			case "Rejected":
				await Promise.all(items.map((item) => run(setIntentState(deps.db, { intentId: item.intentId, state: "failed" }))))
				return json(422, { error: "rejected_by_provider", providerError: outcome.name ?? null })
			case "Conflict":
				return json(409, { error: "provider_conflict", providerError: outcome.name ?? null })
			case "Uncertain":
				await Promise.all(items.map((item) => run(setIntentState(deps.db, { intentId: item.intentId, state: "uncertain" }))))
				return json(502, { error: "send_uncertain", hint: "retry with the same idempotencyKey and the same email" })
		}
	}

	app.post("/resend/emails", async (c) => {
		const body = await decode(SendRequest, c.req.raw)
		if (body instanceof Response) return body
		const principal = c.get("principal")
		const found = await account(principal, body.account)
		if (found instanceof Response) return found
		const issued = await intentFor(principal, found.accountId, body.idempotencyKey)
		const response = await send(
			principal,
			found,
			[{ intentId: issued.intentId, token: issued.token, email: body.email }],
			`gw-intent/${issued.intentId}`,
			false,
		)
		return reshapeSingle(response)
	})

	app.post("/resend/emails/batch", async (c) => {
		const body = await decode(BatchRequest, c.req.raw)
		if (body instanceof Response) return body
		const principal = c.get("principal")
		const found = await account(principal, body.account)
		if (found instanceof Response) return found
		const items = []
		for (const [i, email] of body.emails.entries()) {
			// oxlint-disable-next-line no-await-in-loop -- ordered per-email intents/bindings; each must succeed before the next
			const issued = await intentFor(principal, found.accountId, `${body.idempotencyKey}#${i}`)
			items.push({ intentId: issued.intentId, token: issued.token, email })
		}
		return send(principal, found, items, `gw-batch/${principal.appId}/${body.idempotencyKey}`, true)
	})

	app.notFound(() => json(404, { error: "not_found" }))
	return app
}

/** Single-send responses return the one item flattened: { status, intentId, emailId }. */
const reshapeSingle = async (response: Response) => {
	if (response.status !== 200) return response
	const body = (await response.json()) as { status: string; items: Array<{ intentId: string; emailId: string }> }
	return json(200, { status: body.status, ...body.items[0] })
}
