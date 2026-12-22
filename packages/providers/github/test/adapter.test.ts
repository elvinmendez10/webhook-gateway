import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { Effect } from "effect"
import type { SourceRecord } from "@webhook-gateway/contracts"
import { memorySecretStoreLayer } from "@webhook-gateway/core/testing"
import { makeGitHubAdapter } from "../src/index.ts"

const source = { secretRef: "gh", id: "source" } as SourceRecord
const adapter = makeGitHubAdapter()
const sign = (body: string, key = "current") => "sha256=" + createHmac("sha256", key).update(body).digest("hex")
const request = (body: string, headers: Record<string, string>) => ({
	headers: new Headers(headers),
	body: new TextEncoder().encode(body),
	receivedAt: new Date(),
})
const verify = (body: string, headers: Record<string, string>, secrets = ["current", "previous"]) =>
	Effect.runPromise(
		Effect.result(adapter.verify(request(body, headers), source)).pipe(Effect.provide(memorySecretStoreLayer({ gh: secrets }))),
	)
const headersFor = (body: string, event = "pull_request", delivery = "72d3162e-cc78-11e3-81ab-4c9367dc0958", key = "current") => ({
	"X-GitHub-Event": event,
	"X-GitHub-Delivery": delivery,
	"X-Hub-Signature-256": sign(body, key),
})
const normalized = async (body: string, headers: Record<string, string>) => {
	const verified = await verify(body, headers)
	if (verified._tag !== "Success") throw new Error(`verification failed: ${JSON.stringify(verified.failure)}`)
	return Effect.runPromise(adapter.normalize(verified.success, source))
}

/** Verification outcome as the failure reason, or "accepted". */
const reasons = async (body: string, headers: Record<string, string>) => {
	const r = await verify(body, headers)
	return r._tag === "Failure" ? (r.failure as { reason?: string }).reason : "accepted"
}

const pullRequest = JSON.stringify({
	action: "opened",
	number: 7,
	pull_request: { id: 1001, title: "Add webhook gateway" },
	repository: { id: 1296269, full_name: "acme/agt-engine" },
	organization: { id: 9919, login: "acme" },
	installation: { id: 4242 },
})

describe("GitHub signature verification", () => {
	test("matches GitHub's documented test vector", async () => {
		const body = "Hello, World!"
		const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
		expect(sign(body, "It's a Secret to Everybody")).toBe(header)
		const result = await Effect.runPromise(
			Effect.result(
				adapter.verify(request(body, { "X-GitHub-Event": "ping", "X-GitHub-Delivery": "d-1", "X-Hub-Signature-256": header }), source),
			).pipe(Effect.provide(memorySecretStoreLayer({ gh: ["It's a Secret to Everybody"] }))),
		)
		expect(result._tag).toBe("Success")
	})

	test("valid signature verifies with either rotation secret; identity is event + delivery GUID", async () => {
		const current = await verify(pullRequest, headersFor(pullRequest))
		const previous = await verify(pullRequest, headersFor(pullRequest, "pull_request", "d-prev", "previous"))
		expect(current._tag === "Success" && String(current.success.externalKey)).toBe("pull_request:72d3162e-cc78-11e3-81ab-4c9367dc0958")
		expect(previous._tag).toBe("Success")
	})

	test("tampered body, wrong secret, missing or malformed headers and SHA-1 only are rejected", async () => {
		expect(await reasons(pullRequest.replace("opened", "closed"), headersFor(pullRequest))).toBe("no_matching_signature")
		expect(await reasons(pullRequest, headersFor(pullRequest, "pull_request", "d", "wrong"))).toBe("no_matching_signature")
		expect(await reasons(pullRequest, { "X-GitHub-Event": "push", "X-GitHub-Delivery": "d" })).toBe("missing_headers")
		expect(await reasons(pullRequest, { ...headersFor(pullRequest), "X-Hub-Signature-256": "sha256=XYZ" })).toBe("malformed_headers")
		expect(await reasons(pullRequest, { ...headersFor(pullRequest), "X-GitHub-Event": "Push Event" })).toBe("malformed_headers")
		const sha1Only = { "X-GitHub-Event": "push", "X-GitHub-Delivery": "d", "X-Hub-Signature": "sha1=" + "0".repeat(40) }
		expect(await reasons(pullRequest, sha1Only)).toBe("missing_headers")
	})

	test("an unconfigured secret is an infrastructure failure, not a bad signature", async () => {
		const result = await verify(pullRequest, headersFor(pullRequest), [])
		expect(result._tag === "Failure" && (result.failure as { _tag: string })._tag).toBe("SecretUnavailable")
	})
})

describe("GitHub normalization", () => {
	test("type includes the action; hints cover repository, organization and installation", async () => {
		const outcome = await normalized(pullRequest, headersFor(pullRequest))
		expect(outcome).toMatchObject({
			_tag: "Normalized",
			event: {
				eventType: "com.github.pull_request.opened",
				providerEventType: "pull_request.opened",
				family: "pull_request",
				subject: "repos/acme/agt-engine",
				hints: [
					{ kind: "provider_resource", resourceKind: "github_repository", externalId: "1296269" },
					{ kind: "provider_resource", resourceKind: "github_organization", externalId: "9919" },
					{ kind: "provider_resource", resourceKind: "github_installation", externalId: "4242" },
				],
			},
		})
	})

	test("events without an action keep the bare type; account-level events need an explicit grant", async () => {
		const push = JSON.stringify({ ref: "refs/heads/main", after: "abc", repository: { id: 5, full_name: "acme/site" } })
		expect(await normalized(push, headersFor(push, "push"))).toMatchObject({ event: { eventType: "com.github.push" } })
		const ping = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 1 })
		expect(await normalized(ping, headersFor(ping, "ping"))).toMatchObject({
			event: { eventType: "com.github.ping", hints: [{ kind: "account" }] },
		})
	})

	test("signed but malformed payloads are quarantined with paths only", async () => {
		expect(await normalized("{", headersFor("{"))).toMatchObject({ _tag: "Quarantined", record: { reason: "invalid_json" } })
		const badRepo = JSON.stringify({ action: "opened", repository: { id: "not-a-number" } })
		expect(await normalized(badRepo, headersFor(badRepo))).toMatchObject({
			_tag: "Quarantined",
			record: { reason: "invalid_schema", paths: ["repository.id"] },
		})
	})
})
