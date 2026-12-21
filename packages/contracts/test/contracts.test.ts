/**
 * WG-005 acceptance: malformed IDs and invalid timestamps fail controlled validation; unknown types are
 * represented without accepting unsafe routing; jobs carry identifiers only.
 */
import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import {
	dispatchId,
	EnvelopeError,
	EventId,
	NormalizedEvent,
	QuarantinedEvent,
	serializeEnvelope,
	SourcePublicId,
	UtcTimestamp,
	WorkItem,
} from "../src/index.ts"

const ok = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown) =>
	Schema.decodeUnknownResult(schema)(value)._tag === "Success"

describe("ids and timestamps", () => {
	test("UUID ids accept UUIDs and reject anything else", () => {
		expect(ok(EventId, "0195f4a2-7c1b-7d3e-9a10-4b2c8d6e1f00")).toBe(true)
		for (const bad of ["", "evt_1", "0195f4a2-7c1b-7d3e-9a10", 42, null]) expect(ok(EventId, bad)).toBe(false)
	})

	test("public source ids are opaque and URL-safe", () => {
		expect(ok(SourcePublicId, "src_8fJ2kQ9xLm3Np7Rt")).toBe(true)
		for (const bad of ["src_short", "8fJ2kQ9xLm3Np7Rt0000", "src_../../etc/passwd00", "src_ABC DEF GHI JKL MNO"])
			expect(ok(SourcePublicId, bad)).toBe(false)
	})

	test("timestamps must be UTC RFC 3339 with a real calendar date", () => {
		expect(ok(UtcTimestamp, "2026-12-21T13:00:00Z")).toBe(true)
		expect(ok(UtcTimestamp, "2026-12-21T13:00:00.123Z")).toBe(true)
		for (const bad of ["2026-12-21", "2026-12-21T13:00:00+02:00", "2026-13-45T00:00:00Z", "2026-02-30T00:00:00Z", "yesterday"])
			expect(ok(UtcTimestamp, bad)).toBe(false)
	})
})

describe("events", () => {
	const base = {
		schemaVersion: 1,
		externalKey: "msg_2KWPBgLlAfxdpx2AI54pPJ85f4W",
		provider: "resend",
		sourceId: "0195f4a2-7c1b-7d3e-9a10-4b2c8d6e1f00",
	}

	test("a normalized event decodes with tolerant additive data", () => {
		expect(
			ok(NormalizedEvent, {
				...base,
				providerEventType: "email.delivered",
				eventType: "com.resend.email.delivered",
				family: "outbound_email",
				occurredAt: "2026-12-21T12:59:58.000Z",
				data: { email_id: "x", new_provider_field: { anything: true } },
				hints: [{ kind: "provider_resource", resourceKind: "email", externalId: "x" }],
			}),
		).toBe(true)
	})

	test("unknown authenticated types are represented as a restricted quarantine record (no hints, no data)", () => {
		const record = { ...base, providerEventType: "email.teleported", reason: "unknown_type", paths: [] }
		expect(ok(QuarantinedEvent, record)).toBe(true)
		const decoded = Schema.decodeUnknownSync(QuarantinedEvent)({ ...record, hints: [{ kind: "account" }], data: { secret: 1 } })
		expect("hints" in decoded || "data" in decoded).toBe(false)
	})

	test("invalid hints and timestamps are rejected", () => {
		const event = { ...base, providerEventType: "t", eventType: "com.x.t", family: "f", data: {}, hints: [] }
		expect(ok(NormalizedEvent, { ...event, hints: [{ kind: "trust_me", appId: "x" }] })).toBe(false)
		expect(ok(NormalizedEvent, { ...event, occurredAt: "not-a-time" })).toBe(false)
		expect(ok(NormalizedEvent, { ...event, provider: "Resend!" })).toBe(false)
	})
})

describe("jobs", () => {
	test("work items carry only workId + dispatchVersion", () => {
		const item = Schema.decodeUnknownSync(WorkItem)({
			workId: "0195f4a2-7c1b-7d3e-9a10-4b2c8d6e1f00",
			dispatchVersion: 2,
			payload: "secret",
		})
		expect(Object.keys(item).toSorted()).toEqual(["dispatchVersion", "workId"])
		expect(dispatchId(item)).toBe("0195f4a2-7c1b-7d3e-9a10-4b2c8d6e1f00:2")
		expect(ok(WorkItem, { workId: "0195f4a2-7c1b-7d3e-9a10-4b2c8d6e1f00", dispatchVersion: 0 })).toBe(false)
		expect(ok(WorkItem, { workId: "w-1", dispatchVersion: 1 })).toBe(false)
	})
})

describe("CloudEvents envelope", () => {
	test("serialization is deterministic regardless of key order", () => {
		const a = serializeEnvelope({
			id: "e1",
			source: "/s",
			type: "t",
			time: new Date(0),
			schemaversion: "1",
			data: { b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } },
		})
		const b = serializeEnvelope({
			id: "e1",
			source: "/s",
			type: "t",
			time: new Date(0),
			schemaversion: "1",
			data: { a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 },
		})
		expect(a).toBe(b)
		expect(Object.keys(JSON.parse(a))).toEqual(["specversion", "id", "source", "type", "time", "datacontenttype", "schemaversion", "data"])
	})

	test("rejects values that cannot round-trip as JSON", () => {
		expect(() =>
			serializeEnvelope({ id: "e", source: "/s", type: "t", time: new Date(0), schemaversion: "1", data: { n: Number.NaN } }),
		).toThrow(EnvelopeError)
		expect(() =>
			serializeEnvelope({ id: "e", source: "/s", type: "t", time: new Date(0), schemaversion: "1", data: { d: new Date() as never } }),
		).toThrow(EnvelopeError)
	})
})
