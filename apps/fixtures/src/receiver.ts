/**
 * Development-only delivery receiver (WG-006 fixtures). Verifies Standard Webhooks signatures the way a
 * real consumer app would and logs what arrived (ids and types only).
 *   FIXTURE_SIGNING_SECRET=whsec_… FIXTURE_PORT=4010 bun run --cwd apps/fixtures receiver
 */
import { Webhook } from "standardwebhooks"

const secret = process.env.FIXTURE_SIGNING_SECRET
const port = Number(process.env.FIXTURE_PORT ?? 4010)
const verifier = secret ? new Webhook(secret) : undefined

const server = Bun.serve({
	hostname: "127.0.0.1",
	port,
	async fetch(request) {
		if (request.method !== "POST") return new Response(null, { status: 404 })
		const body = await request.text()
		let verified = false
		try {
			verifier?.verify(body, Object.fromEntries(request.headers.entries()))
			verified = verifier !== undefined
		} catch {
			verified = false
		}
		let type: string | undefined
		try {
			type = (JSON.parse(body) as { type?: string }).type
		} catch {
			type = undefined
		}
		console.log(JSON.stringify({ msg: "delivery received", deliveryId: request.headers.get("webhook-id"), type, verified }))
		return new Response(null, { status: verified ? 204 : 401 })
	},
})

console.log(
	JSON.stringify({ msg: "fixture receiver listening", url: `http://127.0.0.1:${server.port}`, verifying: verifier !== undefined }),
)
