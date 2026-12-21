/**
 * WG-025 (AIR-1858): delivery state machine (pure).
 *
 *   pending ──claim──► processing ──2xx──► delivered
 *      ▲                   │  ├──temporary failure──► retrying ──due/claim──► processing
 *      │                   │  └──exhausted/permanent──► dead_letter ──audited replay──► pending
 *   pending/retrying ──revoke──► cancelled
 *   processing ──lease expired (recovery)──► retrying | dead_letter   (attempt recorded as "uncertain")
 *
 * Pausing a subscription or destination never changes the state: it only prevents new claims.
 */
import type { Decision } from "./retry-policy.ts"

export const DELIVERY_STATES = ["pending", "processing", "retrying", "delivered", "dead_letter", "cancelled"] as const
export type DeliveryState = (typeof DELIVERY_STATES)[number]

export type DeliveryTransition =
	| "claim"
	| "succeed"
	| "retry"
	| "dead_letter"
	| "revoke"
	| "replay"
	| "lease_expired_retry"
	| "lease_expired_dead_letter"

const TRANSITIONS: Record<DeliveryTransition, { readonly from: ReadonlyArray<DeliveryState>; readonly to: DeliveryState }> = {
	claim: { from: ["pending", "retrying"], to: "processing" },
	succeed: { from: ["processing"], to: "delivered" },
	retry: { from: ["processing"], to: "retrying" },
	dead_letter: { from: ["processing"], to: "dead_letter" },
	revoke: { from: ["pending", "retrying"], to: "cancelled" },
	replay: { from: ["dead_letter"], to: "pending" },
	lease_expired_retry: { from: ["processing"], to: "retrying" },
	lease_expired_dead_letter: { from: ["processing"], to: "dead_letter" },
}

/** The target state, or undefined when the transition is not allowed from `from`. */
export const transition = (from: DeliveryState, event: DeliveryTransition): DeliveryState | undefined => {
	const rule = TRANSITIONS[event]
	return rule.from.includes(from) ? rule.to : undefined
}

export const isTerminal = (state: DeliveryState) => state === "delivered" || state === "dead_letter" || state === "cancelled"

/** Maps a retry-policy decision (for a processing delivery) to the transition to apply. */
export const transitionFor = (decision: Decision): DeliveryTransition => {
	switch (decision._tag) {
		case "Delivered":
			return "succeed"
		case "Retry":
			return "retry"
		case "DeadLetter":
			return "dead_letter"
		case "PauseDestination":
			// The destination is paused; this delivery waits (retrying) until an operator re-enables it.
			return "retry"
	}
}

/** Attempt outcome recorded in delivery_attempts for a decision. */
export const attemptOutcomeFor = (decision: Decision): "delivered" | "retryable" | "dead_letter" | "paused" => {
	switch (decision._tag) {
		case "Delivered":
			return "delivered"
		case "Retry":
			return "retryable"
		case "DeadLetter":
			return "dead_letter"
		case "PauseDestination":
			return "paused"
	}
}
