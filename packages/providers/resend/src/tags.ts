/**
 * Resend correlation tag (WG-016, decision 0001). The gateway-issued token travels in this tag and comes
 * back in Resend's email webhooks. The `gw_` prefix is reserved: callers can never set it themselves.
 */
import { Data, Effect } from "effect"

export const CORRELATION_TAG = "gw_ct"
export const RESERVED_TAG_PREFIX = "gw_"
/** Resend tag rule: ASCII letters, numbers, underscores or dashes; up to 75 tags per email. */
const TAG_TEXT = /^[A-Za-z0-9_-]{1,256}$/
const MAX_TAGS_PER_EMAIL = 75

export interface ResendTag {
	readonly name: string
	readonly value: string
}

export class TagPolicyError extends Data.TaggedError("TagPolicyError")<{
	readonly reason: "reserved_tag" | "invalid_tag" | "too_many_tags"
	readonly tagName: string | undefined
}> {}

/** Validates caller tags and appends the server-issued correlation tag. */
export const buildSendTags = (
	callerTags: ReadonlyArray<ResendTag>,
	token: string,
): Effect.Effect<ReadonlyArray<ResendTag>, TagPolicyError> =>
	Effect.suspend(() => {
		for (const tag of callerTags) {
			if (tag.name.toLowerCase().startsWith(RESERVED_TAG_PREFIX))
				return Effect.fail(new TagPolicyError({ reason: "reserved_tag", tagName: tag.name }))
			if (!TAG_TEXT.test(tag.name) || !TAG_TEXT.test(tag.value))
				return Effect.fail(new TagPolicyError({ reason: "invalid_tag", tagName: tag.name }))
		}
		if (callerTags.length + 1 > MAX_TAGS_PER_EMAIL) return Effect.fail(new TagPolicyError({ reason: "too_many_tags", tagName: undefined }))
		return Effect.succeed([...callerTags, { name: CORRELATION_TAG, value: token }])
	})
