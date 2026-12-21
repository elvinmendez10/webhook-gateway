// Isolated HTTPS sink. Only synthetic deliveries from the disposable stack should reach this service.
import { createHmac, timingSafeEqual } from "node:crypto"
const emailKey = Buffer.from(process.env.RECEIVER_KEY!.slice(6), "base64")
const audioKey = Buffer.from(process.env.AUDIO_KEY!.slice(6), "base64")
const seen = new Set<string>()
Bun.serve({
	hostname: "0.0.0.0",
	port: 4443,
	tls: { key: Bun.file("/receiver.key"), cert: Bun.file("/receiver.pem") },
	async fetch(req) {
		const key = new URL(req.url).pathname === "/audio" ? audioKey : emailKey
		const id = req.headers.get("webhook-id")
		const ts = req.headers.get("webhook-timestamp")
		const signature = req.headers.get("webhook-signature") ?? ""
		if (!id || !ts || !/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300 || !/^v1,[\w+/]{43}=$/.test(signature))
			return new Response(null, { status: 401 })
		const body = await req.text()
		const expected = createHmac("sha256", key)
			.update(id + "." + ts + "." + body)
			.digest()
		if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), "base64"))) return new Response(null, { status: 401 })
		const event = JSON.parse(body)
		if (!seen.has(id)) {
			seen.add(id)
			console.log(JSON.stringify({ received: event.type, id }))
		}
		return new Response(null, { status: 204 })
	},
})
