/**
 * Development-only: sends a Svix-signed sample Resend webhook to the local public listener.
 *   bun run --cwd apps/fixtures send:resend <sourcePublicId> [eventType]
 * Signing secret: RESEND_FIXTURE_SECRET (whsec_…), the same value the source's secretRef resolves to.
 */
import { emailEvent, signResend } from "@webhook-gateway/testing"

const [sourcePublicId, eventType = "email.delivered"] = process.argv.slice(2)
const secret = process.env.RESEND_FIXTURE_SECRET
const base = process.env.FIXTURE_PUBLIC_URL ?? `http://127.0.0.1:${process.env.PUBLIC_PORT ?? 3000}`
if (!sourcePublicId || !secret) {
	console.error("usage: RESEND_FIXTURE_SECRET=whsec_… bun run send:resend <sourcePublicId> [eventType]")
	process.exit(1)
}

const body = emailEvent(eventType)
const response = await fetch(`${base}/hooks/resend/${sourcePublicId}`, {
	method: "POST",
	headers: signResend({ secret, body, timestamp: new Date() }),
	body,
})
console.log(JSON.stringify({ msg: "sent", eventType, status: response.status, requestId: response.headers.get("x-request-id") }))
