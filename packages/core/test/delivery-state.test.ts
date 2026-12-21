import { describe, expect, test } from "bun:test"
import { attemptOutcomeFor, DELIVERY_STATES, isTerminal, transition, transitionFor, type DeliveryState } from "../src/delivery-state.ts"

describe("delivery state machine", () => {
	test("the documented transitions are allowed", () => {
		expect(transition("pending", "claim")).toBe("processing")
		expect(transition("retrying", "claim")).toBe("processing")
		expect(transition("processing", "succeed")).toBe("delivered")
		expect(transition("processing", "retry")).toBe("retrying")
		expect(transition("processing", "dead_letter")).toBe("dead_letter")
		expect(transition("pending", "revoke")).toBe("cancelled")
		expect(transition("retrying", "revoke")).toBe("cancelled")
		expect(transition("dead_letter", "replay")).toBe("pending")
		expect(transition("processing", "lease_expired_retry")).toBe("retrying")
	})

	test("everything else is rejected", () => {
		expect(transition("processing", "claim")).toBeUndefined() // no double claim
		expect(transition("delivered", "claim")).toBeUndefined()
		expect(transition("delivered", "retry")).toBeUndefined()
		expect(transition("processing", "revoke")).toBeUndefined() // in-flight requests are not cancelled
		expect(transition("cancelled", "replay")).toBeUndefined()
		expect(transition("pending", "succeed")).toBeUndefined()
	})

	test("terminal states have no outgoing transition except audited replay of dead letters", () => {
		const terminal = DELIVERY_STATES.filter(isTerminal)
		expect(terminal).toEqual(["delivered", "dead_letter", "cancelled"])
		for (const state of terminal as DeliveryState[]) {
			for (const event of ["claim", "succeed", "retry", "dead_letter", "revoke"] as const) expect(transition(state, event)).toBeUndefined()
		}
	})

	test("retry-policy decisions map to transitions and attempt outcomes", () => {
		const now = new Date()
		expect(transitionFor({ _tag: "Delivered" })).toBe("succeed")
		expect(transitionFor({ _tag: "Retry", nextAttempt: 2, dueAt: now, reason: "http_503", honoredRetryAfter: false })).toBe("retry")
		expect(transitionFor({ _tag: "DeadLetter", reason: "destination_gone", lastFailure: "http_410", alertOperator: true })).toBe(
			"dead_letter",
		)
		expect(transitionFor({ _tag: "PauseDestination", reason: "unauthorized", alertOperator: true })).toBe("retry")
		expect(attemptOutcomeFor({ _tag: "PauseDestination", reason: "forbidden", alertOperator: true })).toBe("paused")
	})
})
