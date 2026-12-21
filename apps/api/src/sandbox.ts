/** WG-019. Local tunnel origin with no management, app, health or other source routes. */
import { Hono } from "hono"
import { Schema } from "effect"
import { SourcePublicId } from "@webhook-gateway/contracts"
import type { ApiEnv } from "./types.ts"

export const sandboxOrigin = (app: Hono<ApiEnv>, environment: string, ids: readonly string[]) => {
	const [resend, elevenlabs] = ids
	const valid = Schema.is(SourcePublicId)
	if (environment !== "development" || ids.length !== 2 || !valid(resend) || !valid(elevenlabs) || resend === elevenlabs) {
		throw new Error("Sandbox requires development mode and distinct Resend and ElevenLabs source IDs")
	}
	const origin = new Hono<ApiEnv>()
	// Reuse the normal body limits, request IDs and raw-byte verification without an HTTP relay.
	for (const path of [`/hooks/resend/${resend}`, `/hooks/elevenlabs/${elevenlabs}`]) {
		origin.post(path, (c) => app.fetch(c.req.raw, c.env))
	}
	return origin
}
