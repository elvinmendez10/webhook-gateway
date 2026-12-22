import { Schema } from "effect"
import { SourcePublicId } from "@webhook-gateway/contracts"

export async function checkSandbox(args: readonly string[], request = (url: string, init: RequestInit) => fetch(url, init)) {
	const [base, resend, eleven, mode] = args
	const valid = Schema.is(SourcePublicId)
	if (!base || !valid(resend) || !valid(eleven) || resend === eleven || args.length > 4 || (mode !== undefined && mode !== "--registered"))
		throw new Error("Expected HTTPS origin, Resend ID, ElevenLabs ID and optional --registered")
	const origin = new URL(base)
	if (origin.protocol !== "https:" || origin.origin !== base)
		throw new Error("Use a bare HTTPS origin without credentials or trailing slash")

	async function probe(method: "GET" | "POST", path: string, expected = 404) {
		const response = await request(base + path, {
			method,
			redirect: "manual",
			signal: AbortSignal.timeout(10000),
			...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {}),
		})
		await response.body?.cancel()
		if (response.status !== expected) throw new Error(`${method} ${path} returned ${response.status}, expected ${expected}`)
	}

	for (const path of ["/health/live", "/health/ready", "/hooks/resend/" + resend, "/hooks/elevenlabs/" + eleven]) await probe("GET", path)
	for (const path of ["/rpc/system/status", "/v1/send-intents", "/hooks/resend/" + eleven, "/hooks/elevenlabs/" + resend])
		await probe("POST", path)
	if (mode === "--registered") {
		await probe("POST", "/hooks/resend/" + resend, 401)
		await probe("POST", "/hooks/elevenlabs/" + eleven, 401)
	}
}

if (import.meta.main) {
	await checkSandbox(process.argv.slice(2))
	console.log(
		"Sandbox isolation probes passed." +
			(process.argv.includes("--registered") ? " Both routes rejected unsigned requests." : " Registered routes still need verification."),
	)
}
