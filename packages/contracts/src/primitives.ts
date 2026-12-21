import { Schema } from "effect"

export const ENVIRONMENTS = ["development", "staging", "production"] as const
export const Environment = Schema.Literals(ENVIRONMENTS)
export type Environment = typeof Environment.Type

/** RFC 3339 UTC timestamp with a real calendar date, e.g. 2026-12-21T13:00:00.000Z. */
export const UtcTimestamp = Schema.String.check(
	Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/),
	Schema.makeFilter<string>((value) => {
		const parsed = new Date(value)
		return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value.slice(0, 10) ? true : "invalid calendar date"
	}),
)
export type UtcTimestamp = typeof UtcTimestamp.Type
