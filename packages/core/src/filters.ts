/**
 * WG-012 (AIR-1846): subscription filters. Declarative only: schema-validated equality, membership,
 * existence and prefix operators over APPROVED normalized fields. No executable expressions.
 *
 * Filters only ever NARROW what an already-authorized subscription receives: they run after ownership
 * grants and can never add an event the app is not granted.
 *
 * Semantics:
 * - All conditions must hold (AND). An empty `where` matches every event of an allowed type.
 * - `eventTypes` is an allowlist of normalized types (e.g. "com.resend.email.delivered"); "*" allows all.
 * - Missing values: eq / in / prefix are false; exists is false.
 * - Arrays: eq / in / prefix match when ANY element matches; exists is true for a non-empty array.
 */
import { Schema } from "effect"
import type { NormalizedEvent } from "@webhook-gateway/contracts"

/** Approved fields: normalized attributes, plus `data.` paths of at most 3 segments (letters, digits, _). */
const FIELD = /^(eventType|providerEventType|family|subject|data(\.[A-Za-z_][A-Za-z0-9_]{0,63}){1,3})$/

const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])

export const FilterCondition = Schema.Union([
	Schema.Struct({ field: Schema.String.check(Schema.isPattern(FIELD)), op: Schema.Literal("eq"), value: Scalar }),
	Schema.Struct({
		field: Schema.String.check(Schema.isPattern(FIELD)),
		op: Schema.Literal("in"),
		values: Schema.Array(Scalar).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
	}),
	Schema.Struct({ field: Schema.String.check(Schema.isPattern(FIELD)), op: Schema.Literal("exists") }),
	Schema.Struct({
		field: Schema.String.check(Schema.isPattern(FIELD)),
		op: Schema.Literal("prefix"),
		value: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	}),
])
export type FilterCondition = typeof FilterCondition.Type

export const SubscriptionFilter = Schema.Struct({
	eventTypes: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
	where: Schema.Array(FilterCondition).check(Schema.isMaxLength(20)),
})
export type SubscriptionFilter = typeof SubscriptionFilter.Type

/** Validates untrusted filter JSON (management input or stored rows). */
export const decodeSubscriptionFilter = Schema.decodeUnknownResult(SubscriptionFilter)

/** Own properties only: inherited keys like `constructor` or `__proto__` never resolve. */
const own = (container: unknown, key: string): unknown =>
	container !== null && typeof container === "object" && !Array.isArray(container) && Object.hasOwn(container, key)
		? (container as Record<string, unknown>)[key]
		: undefined

const read = (event: NormalizedEvent, field: string): unknown => {
	if (!field.startsWith("data.")) return own(event, field)
	let current: unknown = event.data
	for (const segment of field.slice(5).split(".")) current = own(current, segment)
	return current
}

const candidates = (value: unknown): ReadonlyArray<unknown> =>
	Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]

const holds = (condition: FilterCondition, event: NormalizedEvent): boolean => {
	const value = read(event, condition.field)
	const items = candidates(value)
	switch (condition.op) {
		case "exists":
			return items.length > 0
		case "eq":
			return items.some((item) => item === condition.value)
		case "in":
			return items.some((item) => condition.values.includes(item as never))
		case "prefix":
			return items.some((item) => typeof item === "string" && item.startsWith(condition.value))
	}
}

export const matchesSubscription = (filter: SubscriptionFilter, event: NormalizedEvent): boolean =>
	(filter.eventTypes.includes("*") || filter.eventTypes.includes(event.eventType)) &&
	filter.where.every((condition) => holds(condition, event))
