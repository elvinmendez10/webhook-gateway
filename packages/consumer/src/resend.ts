/**
 * Typed Resend events as delivered by the gateway (`data` is Resend's own `data` object, unchanged under the
 * "standard" projection). Fields are typed loosely on purpose: providers add fields, and handlers should read
 * only what they need. Catalog: https://resend.com/docs/webhooks/event-types
 */
import type { GatewayEvent } from "./event.ts"

export interface ResendEmailData {
	readonly email_id: string
	readonly created_at: string
	readonly from?: string
	readonly to?: ReadonlyArray<string>
	readonly subject?: string
	readonly tags?: Readonly<Record<string, string>>
	readonly bounce?: { readonly type?: string; readonly subType?: string; readonly message?: string }
	readonly click?: { readonly link?: string; readonly timestamp?: string; readonly ipAddress?: string; readonly userAgent?: string }
	readonly [field: string]: unknown
}

export const RESEND_EMAIL_EVENT_TYPES = [
	"com.resend.email.sent",
	"com.resend.email.delivered",
	"com.resend.email.delivery_delayed",
	"com.resend.email.bounced",
	"com.resend.email.complained",
	"com.resend.email.failed",
	"com.resend.email.scheduled",
	"com.resend.email.suppressed",
	"com.resend.email.opened",
	"com.resend.email.clicked",
] as const
export type ResendEmailEventType = (typeof RESEND_EMAIL_EVENT_TYPES)[number]

export type ResendEmailEvent<T extends ResendEmailEventType = ResendEmailEventType> = GatewayEvent<ResendEmailData, T>

/** Known event types → their data. Other types still reach a `"*"` handler as untyped records. */
export type KnownEvents = { readonly [K in ResendEmailEventType]: ResendEmailData } & {
	readonly "com.resend.email.received": Readonly<Record<string, unknown>> & { readonly email_id?: string }
}
