# 0002: Destination isolation, rate limits and circuit breaker in PostgreSQL

- Status: accepted (pending review by Angel)
- Issue: WG-028 / AIR-1865
- Date: 2026-12-21

## Context

WG-028 asks for the following:

- per-destination concurrency (initially 3) and throughput (initially 5/s), enforced across worker replicas;
- fair scheduling;
- a circuit breaker.

It allows "a compatible atomic Redis limiter or database-based limiter with documented behavior".

## Decision

Enforce every limit in PostgreSQL, inside the delivery claim transaction.

- **Atomicity:** the claim already locks the work row and the delivery row. It now also locks the destination's `destination_limits` row (`FOR UPDATE`). The breaker, concurrency and rate checks and the claim itself all commit together, so they are atomic across replicas.
- **Concurrency:** counts unexpired `processing` claims for the destination, using the existing partial index on `processing` rows. Half-open allows 1.
- **Throughput:** evenly spaced send slots (GCRA without burst), spaced at `1s / rate_per_second`.
  - A delivery over the rate reserves the next slot in `deliveries.rate_admitted_at` and is rescheduled to it.
  - A backlog drains at exactly the configured rate. Each item is handled about twice instead of spinning.
  - A slot left unused for more than 10s is forfeited, so stale slots can't be spent together as a burst.
  - Actual send starts are also kept at least `1s / rate_per_second` apart (`last_admitted_at`). Deliveries can return later than their slot (relay latency, busy consumers), so slots alone would let several late ones start together; the minimum gap prevents that burst. It's rounded down to whole milliseconds, so rates above 1000/s don't enforce one.
- **Circuit breaker:** consecutive network errors, timeouts and 5xx count as failures. 429 is neutral, because Retry-After already handles it. Any other response proves the destination is reachable.
  - After `failure_threshold` failures (default 5), the breaker opens for `cool_down_ms` (default 60s).
  - Deferred deliveries wake up spread over a short window after the cool-down, not all at once.
  - Then exactly one half-open probe runs: success closes the breaker, failure re-opens it.
  - `circuit_opened` is logged as an alert; `circuit_closed` is logged at info level.
- **No attempt consumed:** a deferred delivery gets a new work generation at the time it may run. No attempt row is written and `attempt_count` is unchanged.
- **Fairness:** a deferral releases its consumer slot immediately. Across the fleet, a slow, failing or flooded destination holds at most `max_concurrency` in-flight requests, and other destinations' work is never queued behind it.
- **Global concurrency:** `delivery.concurrency` consumers per worker replica (16 in production).

## Why not a Redis limiter

- **No disagreement:** the claim must be in PostgreSQL anyway (authoritative state). A Redis limiter would be a second system that could disagree with the claim: a token taken in Redis, then the claim rolls back.
- **Zero extra Redis commands for limiting:** on Upstash, every command is billed (WG-020). A Redis limiter adds at least one script call per claim, and more for the breaker. There are no limiter keys or TTLs in Redis, so Redis TTL behaviour doesn't apply.
- **Cost of a deferral:** one queue offer and one take, the same as any work item. Deferrals are bounded:
  - roughly one per item for rate limiting (it returns at its reserved slot);
  - one per cool-down for an open breaker;
  - one per `busyRecheckMs` (default 1s) while a destination is at its concurrency cap.
- **Contention:** one row per destination, held for a few milliseconds per claim. That is negligible at the per-destination rates involved.

## Failure behaviour

- **Limiter unavailable** (PostgreSQL down): claims fail before any HTTP request and the queue retries them later, so delivery stops safely.
  - Ingress needs the same database to accept work, so it never accepts work the limiter couldn't later govern.
- **Redis down:** limits are unaffected. The relay keeps work in the outbox until Redis is back (WG-021/023).

## Verification

`apps/worker/test/integration/isolation.test.ts`, run against local PostgreSQL 17 and Redis 7.4:

- **Claim checks at fixed clock times:**
  - rate slots are spaced exactly and a reserved slot is not charged twice;
  - concurrency is capped and frees up when a request finishes;
  - the breaker opens after the threshold, defers without attempts, allows one half-open probe and closes on success.
- **Two worker replicas sharing one Redis queue:**
  - in-flight requests to a concurrency-3 destination peak at exactly 3;
  - a 5/s destination never exceeds 6 starts in any 1s window (one allowed for scheduling noise), and 12 sends take at least 2.2s (the 5/s schedule minus 400 ms tolerance);
  - every delivery took exactly one HTTP attempt.
- **Failing next to healthy:**
  - a permanently failing destination (503 every time) runs alongside a healthy one;
  - all 20 healthy deliveries finish within the test's 10s bound while the failing one stays down;
  - HTTP attempts to the failing destination are bounded by the threshold plus one probe per cool-down;
  - once the failing destination recovers, the breaker closes and its backlog drains.

The limiter does not use Redis, so an Upstash run adds nothing to the limit checks. The queue itself was already verified on Upstash in WG-020.

## Follow-ups

- Per-destination limits are set with `setDestinationLimits`; the management API (WG-031+) should expose them.
- Breaker state is available through `destinationHealth` for the operator dashboard (WG-040).
