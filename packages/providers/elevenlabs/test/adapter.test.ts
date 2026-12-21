import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js"
import { Effect } from "effect"
import type { SourceRecord } from "@webhook-gateway/contracts"
import { memorySecretStoreLayer } from "@webhook-gateway/core/testing"
import { makeElevenLabsAdapter } from "../src/index.ts"

const source = { secretRef: "test", id: "source" } as SourceRecord
const adapter = makeElevenLabsAdapter()
const now = Math.floor(Date.now() / 1000)
const raw = JSON.stringify(
	{ type: "post_call_audio", event_timestamp: now, data: { agent_id: "a", conversation_id: "c", full_audio: "YWJj", label: "café" } },
	null,
	2,
)
const sign = (body: string, t = now, key = "old") =>
	"t=" +
	t +
	",v0=" +
	createHmac("sha256", key)
		.update(t + "." + body)
		.digest("hex")
const verify = (body: string, header = sign(body)) =>
	Effect.runPromise(
		adapter
			.verify(
				{
					headers: new Headers(header ? { "ElevenLabs-Signature": header } : {}),
					body: new TextEncoder().encode(body),
					receivedAt: new Date(now * 1000),
				},
				source,
			)
			.pipe(Effect.provide(memorySecretStoreLayer({ test: ["current", "old"] }))),
	)
test("official SDK and adapter accept identical UTF-8 bytes during key rotation", async () => {
	const client = new ElevenLabsClient({ apiKey: "unused" })
	expect(await client.webhooks.constructEvent(raw, sign(raw), "old")).toEqual(JSON.parse(raw))
	const result = await verify(raw)
	expect(String(result.externalKey)).toBe("post_call_audio:c")
	expect(result.signedAt?.getTime()).toBe(now * 1000)
	expect((await verify(raw, sign(raw, now, "current"))).externalKey).toBe(result.externalKey)
})
test("missing, ambiguous, stale, future, wrong-key and tampered requests fail", async () => {
	await Promise.all(
		["", sign(raw) + ",t=0", sign(raw, now - 1801), sign(raw, now + 1801), sign(raw, now, "wrong")].map((header) =>
			expect(verify(raw, header)).rejects.toThrow(),
		),
	)
	await expect(verify(raw.replace("YWJj", "YWJh"), sign(raw))).rejects.toThrow()
	await expect(verify("{", sign(raw))).rejects.toThrow()
})
test("signed malformed events are isolated from legitimate conversation IDs", async () => {
	await Promise.all(
		[
			"{",
			raw.replace("YWJj", "!!!!"),
			raw.replace("post_call_audio", "unknown"),
			raw.replace('"event_timestamp": ' + now, '"event_timestamp": -1'),
		].map(async (body) => {
			const verified = await verify(body)
			expect(verified.externalKey).toStartWith("quarantine:")
			expect((await Effect.runPromise(adapter.normalize(verified, source)))._tag).toBe("Quarantined")
		}),
	)
})

for (const type of ["voice_removal_notice", "voice_removal_notice_withdrawn", "voice_removed"]) {
	test(type + " uses only its own voice binding, preserves retry identity and separates subsequent notices", async () => {
		const fixture = (time: number) =>
			JSON.stringify({
				type,
				event_timestamp: time,
				data: {
					voice_id: "voice_123",
					...(type === "voice_removal_notice" ? { future_removal_timestamp: now + 86400 } : {}),
					...(type === "voice_removal_notice_withdrawn" ? {} : { suggested_voices: [["https://example.test/other", "Alternative"]] }),
				},
			})
		const first = await verify(fixture(now))
		const normalized = await Effect.runPromise(adapter.normalize(first, source))
		expect(normalized).toMatchObject({
			_tag: "Normalized",
			event: {
				eventType: "com.elevenlabs." + type,
				subject: "voices/voice_123",
				family: "voice",
				hints: [{ kind: "provider_resource", resourceKind: "voice", externalId: "voice_123" }],
			},
		})
		expect((await verify(fixture(now))).externalKey).toBe(first.externalKey)
		expect((await verify(fixture(now + 1))).externalKey).not.toBe(first.externalKey)
		const invalid = await verify(fixture(now).replace("voice_id", "agent_id"))
		expect((await Effect.runPromise(adapter.normalize(invalid, source)))._tag).toBe("Quarantined")
	})
}
