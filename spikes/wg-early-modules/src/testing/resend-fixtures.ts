/**
 * Synthetic, test-only Resend fixtures (target home: packages/testing).
 * Secrets here are random test values, never real ones. Real redacted fixtures get added
 * once a provider sandbox delivers events through the gateway (WG-019).
 */
import { Buffer } from "node:buffer"
import { Webhook } from "svix"

/** Fixed test clock used by the suites. */
export const TEST_NOW = new Date("2026-12-21T13:00:00.000Z")

export const testSecret = (seed = crypto.getRandomValues(new Uint8Array(32))) =>
	`whsec_${Buffer.from(seed).toString("base64")}`

/** Shape follows https://resend.com/docs/webhooks/emails/delivered (tags arrive as an object). */
export const emailEvent = (type: string, emailId = "4ef9a417-02e9-4d39-ad75-9611e0fcc33c") =>
	JSON.stringify({
		type,
		created_at: "2026-12-21T12:59:58.000Z",
		data: {
			created_at: "2026-12-21T12:59:50.000Z",
			email_id: emailId,
			from: "Acme <onboarding@example.com>",
			to: ["delivered@resend.dev"],
			subject: "Sending this example",
			tags: { category: "confirm_email" },
		},
	})

export const signResend = (options: {
	readonly secret: string
	readonly body: string
	readonly id?: string
	readonly timestamp?: Date
}): Headers => {
	const id = options.id ?? `msg_${crypto.randomUUID().replaceAll("-", "")}`
	const timestamp = options.timestamp ?? TEST_NOW
	const signature = new Webhook(options.secret).sign(id, timestamp, options.body)
	return new Headers({
		"content-type": "application/json",
		"svix-id": id,
		"svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
		"svix-signature": signature,
	})
}
