import { createHash } from "node:crypto"
import { Schema } from "effect"
import { RESEND_API_BASE } from "../src/client.ts"
import { RESEND_EVENT_CATALOG } from "../src/normalize.ts"

const Page = Schema.Struct({
	object: Schema.Literal("list"),
	has_more: Schema.Boolean,
	data: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			endpoint: Schema.String,
			status: Schema.Literals(["enabled", "disabled"]),
			events: Schema.Array(Schema.String),
		}),
	),
})
const known = new Set<string>(Object.values(RESEND_EVENT_CATALOG).flat())
const sorted = (values: string[]) => [...new Set(values)].toSorted()

export async function inventory(key: string, gatewayId?: string, request = (url: URL, init: RequestInit) => fetch(url, init)) {
	if (!key.trim()) throw new Error("Set RESEND_API_KEY in the operator environment")
	const url = new URL("/webhooks", RESEND_API_BASE)
	const rows = new Map<string, { id: string; host: string; endpointHash: string; status: string; events: string[] }>()
	for (;;) {
		const response = await request(url, {
			method: "GET",
			redirect: "error",
			headers: { authorization: "Bearer " + key },
			signal: AbortSignal.timeout(10000),
		}).catch(() => {
			throw new Error("Resend inventory request failed")
		})
		if (!response.ok) throw new Error("Resend inventory returned HTTP " + response.status)
		const page: unknown = await response.json().catch(() => null)
		if (!Schema.is(Page)(page) || (page.has_more && !page.data.length)) throw new Error("Incomplete webhook list")
		for (const { id, endpoint, status, events } of page.data) {
			if (!id || rows.has(id) || !URL.canParse(endpoint) || !/^https?:\/\//i.test(endpoint))
				throw new Error("Invalid or repeated webhook registration")
			rows.set(id, {
				id,
				host: new URL(endpoint).host,
				endpointHash: createHash("sha256").update(endpoint).digest("hex"),
				status,
				events: sorted([...events]),
			})
		}
		if (!page.has_more) break
		url.searchParams.set("after", page.data.at(-1)!.id)
	}
	const registrations = [...rows.values()].toSorted((a, b) => a.id.localeCompare(b.id))
	const enabled = registrations.filter((row) => row.status === "enabled")
	const requiredEvents = sorted(enabled.flatMap((row) => row.events))
	const gateway = gatewayId ? rows.get(gatewayId) : undefined
	if (gatewayId !== undefined && gateway?.status !== "enabled") throw new Error("Gateway registration is missing or disabled")
	return {
		capturedAt: new Date().toISOString(),
		total: rows.size,
		enabled: enabled.length,
		disabled: rows.size - enabled.length,
		requiredEvents,
		unknownEvents: requiredEvents.filter((event) => !known.has(event)),
		gatewayId,
		missingGatewayEvents: gateway ? requiredEvents.filter((event) => !gateway.events.includes(event)) : null,
		registrations,
	}
}

const Baseline = Schema.Struct({
	registrations: Schema.Array(
		Schema.Struct({ id: Schema.String, status: Schema.Literals(["enabled", "disabled"]), events: Schema.Array(Schema.String) }),
	),
})

export function compareBaseline(before: unknown, current: Awaited<ReturnType<typeof inventory>>) {
	if (!Schema.is(Baseline)(before) || new Set(before.registrations.map((row) => row.id)).size !== before.registrations.length)
		throw new Error("Invalid inventory baseline")
	const gateway = current.registrations.find((row) => row.id === current.gatewayId)
	if (!gateway) throw new Error("Comparison requires an enabled gateway registration")
	const enabled = before.registrations.filter((row) => row.status === "enabled")
	const previous = sorted(enabled.flatMap((row) => row.events))
	return {
		registrationsRemovedNet: before.registrations.length - current.total,
		enabledReduction: enabled.length - current.enabled,
		missingBaselineEvents: previous.filter((event) => !gateway.events.includes(event)),
	}
}

if (import.meta.main) {
	try {
		if (process.argv.length > 4) throw new Error("Usage: bun run gw:inventory [gateway-registration-id [baseline.json]]")
		const [gatewayId, file] = process.argv.slice(2)
		const report = await inventory(process.env.RESEND_API_KEY ?? "", gatewayId)
		const comparison = file
			? compareBaseline(
					await Bun.file(file)
						.json()
						.catch(() => null),
					report,
				)
			: undefined
		console.log(JSON.stringify({ ...report, comparison }, null, 2))
		if (comparison?.missingBaselineEvents.length || report.missingGatewayEvents?.length) process.exitCode = 2
	} catch (error) {
		console.error(error instanceof Error ? error.message : "Inventory unavailable")
		process.exitCode = 1
	}
}
