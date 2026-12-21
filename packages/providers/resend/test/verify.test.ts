import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test"
import { Effect, Exit } from "effect"
import type { InvalidSignatureReason } from "@webhook-gateway/contracts"
import { verifyResendWebhook } from "../src/verify.ts"
import { emailEvent, signResend, TEST_NOW, testSecret } from "@webhook-gateway/testing"

const secret = testSecret()
const otherSecret = testSecret()

const run = (input: Parameters<typeof verifyResendWebhook>[0]) => Effect.runPromise(Effect.exit(verifyResendWebhook(input)))

const expectFailure = async (input: Parameters<typeof verifyResendWebhook>[0], reason: InvalidSignatureReason) => {
	const exit = await run(input)
	expect(Exit.isFailure(exit)).toBe(true)
	if (Exit.isFailure(exit)) {
		expect(JSON.stringify(exit.cause)).toContain(reason)
	}
}

beforeAll(() => setSystemTime(TEST_NOW))
afterAll(() => setSystemTime())

describe("WG-014 Resend signature adapter", () => {
	test("valid signature passes and keeps the exact raw bytes", async () => {
		const body = emailEvent("email.delivered")
		const headers = signResend({ secret, body, id: "msg_valid" })
		const exit = await run({ rawBody: body, headers, secretRef: "src-test", secrets: [secret] })
		expect(Exit.isSuccess(exit)).toBe(true)
		if (Exit.isSuccess(exit)) {
			expect(exit.value.messageId).toBe("msg_valid")
			expect(exit.value.signedAt.toISOString()).toBe(TEST_NOW.toISOString())
			expect(new TextDecoder().decode(exit.value.rawBody)).toBe(body)
		}
	})

	test("Uint8Array bodies verify byte for byte", async () => {
		const body = emailEvent("email.delivered")
		const headers = signResend({ secret, body })
		const exit = await run({ rawBody: new TextEncoder().encode(body), headers, secretRef: "src-test", secrets: [secret] })
		expect(Exit.isSuccess(exit)).toBe(true)
	})

	test("wrong source secret fails", async () => {
		const body = emailEvent("email.delivered")
		await expectFailure(
			{ rawBody: body, headers: signResend({ secret, body }), secretRef: "src-test", secrets: [otherSecret] },
			"no_matching_signature",
		)
	})

	test("expired timestamp fails (outside 5-minute tolerance)", async () => {
		const body = emailEvent("email.delivered")
		const old = new Date(TEST_NOW.getTime() - 6 * 60_000)
		await expectFailure(
			{ rawBody: body, headers: signResend({ secret, body, timestamp: old }), secretRef: "src-test", secrets: [secret] },
			"timestamp_too_old",
		)
	})

	test("future timestamp fails", async () => {
		const body = emailEvent("email.delivered")
		const future = new Date(TEST_NOW.getTime() + 6 * 60_000)
		await expectFailure(
			{ rawBody: body, headers: signResend({ secret, body, timestamp: future }), secretRef: "src-test", secrets: [secret] },
			"timestamp_too_new",
		)
	})

	test("timestamp at the edge of tolerance still passes", async () => {
		const body = emailEvent("email.delivered")
		const edge = new Date(TEST_NOW.getTime() - 4 * 60_000 - 59_000)
		expect(
			Exit.isSuccess(
				await run({ rawBody: body, headers: signResend({ secret, body, timestamp: edge }), secretRef: "src-test", secrets: [secret] }),
			),
		).toBe(true)
	})

	test("altered whitespace fails", async () => {
		const body = emailEvent("email.delivered")
		const headers = signResend({ secret, body })
		await expectFailure({ rawBody: `${body} `, headers, secretRef: "src-test", secrets: [secret] }, "no_matching_signature")
		await expectFailure(
			{ rawBody: JSON.stringify(JSON.parse(body), null, 2), headers, secretRef: "src-test", secrets: [secret] },
			"no_matching_signature",
		)
	})

	test("altered body fails", async () => {
		const body = emailEvent("email.delivered")
		const headers = signResend({ secret, body })
		await expectFailure(
			{ rawBody: body.replace("delivered@resend.dev", "attacker@example.com"), headers, secretRef: "src-test", secrets: [secret] },
			"no_matching_signature",
		)
	})

	test("two different webhook ids for the same email and event type are both retained", async () => {
		const body = emailEvent("email.opened")
		const first = await run({
			rawBody: body,
			headers: signResend({ secret, body, id: "msg_open_1" }),
			secretRef: "src-test",
			secrets: [secret],
		})
		const second = await run({
			rawBody: body,
			headers: signResend({ secret, body, id: "msg_open_2" }),
			secretRef: "src-test",
			secrets: [secret],
		})
		expect(Exit.isSuccess(first) && Exit.isSuccess(second)).toBe(true)
		if (Exit.isSuccess(first) && Exit.isSuccess(second)) {
			expect(first.value.messageId).not.toBe(second.value.messageId)
		}
	})

	test("secret rotation: a message signed with the previous secret still verifies", async () => {
		const body = emailEvent("email.delivered")
		const headers = signResend({ secret: otherSecret, body })
		expect(Exit.isSuccess(await run({ rawBody: body, headers, secretRef: "src-test", secrets: [secret, otherSecret] }))).toBe(true)
	})

	test("signature header carrying several signatures (provider-side rotation) verifies", async () => {
		const body = emailEvent("email.delivered")
		const a = signResend({ secret: otherSecret, body, id: "msg_multi" })
		const b = signResend({ secret, body, id: "msg_multi" })
		a.set("svix-signature", `${a.get("svix-signature")} ${b.get("svix-signature")}`)
		expect(Exit.isSuccess(await run({ rawBody: body, headers: a, secretRef: "src-test", secrets: [secret] }))).toBe(true)
	})

	test("missing headers fail before verification", async () => {
		const body = emailEvent("email.delivered")
		for (const name of ["svix-id", "svix-timestamp", "svix-signature"]) {
			const headers = signResend({ secret, body })
			headers.delete(name)
			await expectFailure({ rawBody: body, headers, secretRef: "src-test", secrets: [secret] }, "missing_headers")
		}
	})

	test("malformed headers fail before verification", async () => {
		const body = emailEvent("email.delivered")
		const cases: Array<[string, string]> = [
			["svix-timestamp", "yesterday"],
			["svix-signature", "sha256=abc"],
			["svix-id", "msg with spaces"],
		]
		for (const [name, value] of cases) {
			const headers = signResend({ secret, body })
			headers.set(name, value)
			await expectFailure({ rawBody: body, headers, secretRef: "src-test", secrets: [secret] }, "malformed_headers")
		}
	})

	test("no configured secret is an availability failure, not a credential failure", async () => {
		const body = emailEvent("email.delivered")
		const exit = await run({ rawBody: body, headers: signResend({ secret, body }), secretRef: "src-test", secrets: [] })
		expect(Exit.isFailure(exit)).toBe(true)
		const error = Exit.isFailure(exit) ? exit.cause : undefined
		expect(JSON.stringify(error)).toContain("SecretUnavailable")
	})
})
