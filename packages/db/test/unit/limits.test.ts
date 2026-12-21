import { describe, expect, test } from "bun:test"
import type { TransportResult } from "@webhook-gateway/core"
import { breakerSignalFor } from "../../src/limits.ts"

const response = (status: number): TransportResult => ({ _tag: "Response", status, retryAfter: undefined, bodyBytesRead: 0, durationMs: 1 })

describe("WG-028 breaker signals", () => {
	test("unavailable local payloads do not penalize a destination", () => {
		expect(breakerSignalFor({ _tag: "LocalError", reason: "payload_unavailable", durationMs: 0 })).toBe("neutral")
	})
	test("network errors, timeouts and 5xx are failures", () => {
		for (const reason of ["timeout", "connection", "tls", "unknown"] as const)
			expect(breakerSignalFor({ _tag: "NetworkError", reason, durationMs: 1 })).toBe("failure")
		for (const status of [500, 502, 503, 504]) expect(breakerSignalFor(response(status))).toBe("failure")
	})

	test("429 is neutral (Retry-After handles it); any other response proves the destination is reachable", () => {
		expect(breakerSignalFor(response(429))).toBe("neutral")
		for (const status of [200, 204, 400, 401, 404, 410, 422]) expect(breakerSignalFor(response(status))).toBe("success")
	})
})
