/** Queue job contract (WG-005). Identifiers only: no raw payload and no secrets ever go to Redis. */
import { Schema } from "effect"
import { WorkId } from "./ids.ts"

export const WorkItem = Schema.Struct({
	workId: WorkId,
	/** Bumped on every redispatch; completed ids stay reserved in the queue store (WG-020 finding 4). */
	dispatchVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type WorkItem = typeof WorkItem.Type

/** Stable queue id for one dispatch of one work row: repeated offers of the same dispatch dedupe. */
export const dispatchId = (item: WorkItem): string => `${item.workId}:${item.dispatchVersion}`
