# Gateway release evidence

Run date 2026-12-21. Local Docker on ARM64 with Bun 1.4.5, PostgreSQL 17 and Redis 7.4. The API, worker and TLS receiver ran as separate processes. The fixtures used synthetic data and disposable secrets. The provider accounts and live endpoint counts were unchanged.

## Reproduce

From a clean checkout with Bun, Docker Compose and OpenSSL available, run the following commands. The integration suite uses the development infrastructure and dedicated test databases. The release check creates a separate Compose project with random credentials, a private network and an ephemeral host loopback port. It stops only that project's services and removes its volumes and temporary directory on exit.

```sh
bun install --frozen-lockfile
bun run check
bun run local:up
bun run test:integration
bun run release:check
```

## Measurements

A local burst of 1,600 signed Resend POSTs with 16 clients and 100 sequential requests per client reached 3,481 requests per second. Client-observed latency was 4.17 ms at p50, 8.04 ms at p95 and 11.43 ms at p99. The measurement includes request signing, loopback HTTP and durable acceptance. The worker was stopped to isolate ingestion. All 1,604 unique events, including the outage and audio cases, survived the API restart. The worker drained them in 9.941 seconds with 1,604 distinct signed receipts, no remaining work and zero deliveries to the unauthorized wildcard subscriber.

The recorded drain time predates the paired restore and downstream retry checks. The current rehearsal deliberately adds a retry delay. Compare ingestion throughput separately from the time spent waiting for retries.

These are short local measurements. The destination was deliberately configured for 12 concurrent requests and 10,000 starts per second to avoid the normal five-per-second limit. The test uses a single email resource and synthetic recording. Internet latency, a managed database, Upstash cost, long-term retention and sustained traffic were outside this run. Measure again on the intended host before committing to throughput targets.

## Failure checks

| Exercise                                                                                    | Observed result                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production image started with test configuration                                            | Startup rejected the development namespace and incompatible database settings.                                                                                                                                                     |
| Empty database                                                                              | Migration completed before serving traffic. The API and worker used separate runtime logins with restricted grants.                                                                                                                |
| Tampered body and private route on the public port                                          | HTTP 401 and 404 respectively.                                                                                                                                                                                                     |
| Stop Redis                                                                                  | Readiness reported degraded Redis. A signed request was durably accepted and delivered after recovery.                                                                                                                             |
| Stop PostgreSQL                                                                             | Readiness and ingress returned 503. An identical retry was accepted when the database returned.                                                                                                                                    |
| 24 concurrent submissions of one signed identity                                            | One acceptance and 23 duplicate acknowledgements.                                                                                                                                                                                  |
| Repeat a recording with a 4 MiB base64 field                                                | One encrypted file-backed delivery.                                                                                                                                                                                                |
| Register the same endpoint twice, collide normalized key names or claim another app's agent | Registration rejected. The conflicting application creation rolled back.                                                                                                                                                           |
| Restart the API with pending outbox work                                                    | Previously accepted identity remained a duplicate. Every unique event reached the authorized receiver.                                                                                                                             |
| Pause and resume                                                                            | Mismatched source and suspended application rejected. Repeated pause was idempotent. For each provider, a paused event was ignored and a new event after resume was delivered. Four actual state changes produced four audit rows. |
| Additional database and worker integration cases                                            | Disk-write failure, stale leases, Redis loss, crash recovery, retry exhaustion, replay, grant revocation, competing workers, circuit breaking and a lost consumer acknowledgement are covered by the automated suites.             |

The first rehearsal exposed a database wait longer than the client timeout and a missing worker runtime dependency. The image now includes Drizzle for the worker. Database connection setup has a three-second timeout and the ingress effect has a five-second deadline. An interrupted response can still be followed by a database commit. Retry with the same provider identity.

## Additional recovery checks

[PR #14](https://github.com/elvinmendez10/webhook-gateway/pull/14) passed the container rehearsal with a fresh PostgreSQL restore and a separate copy of the encrypted payload volume. The backlog and deduplication state survived, and the worker delivered the restored recording. The rehearsal reused the cluster roles and encryption keys.

The downstream retry check makes the TLS receiver record the first audio delivery once and return HTTP 503. The receiver verifies the signature again and compares the retry body digest for the same webhook ID. The rehearsal requires one receipt, a matching retry and two database attempts in order, first retryable (503) and then delivered (204). This exercises consumer deduplication within the running fixture. Production consumers need durable idempotency across restarts.

## Redis TLS disconnect

`apps/worker/test/integration/redis-tls.test.ts` runs the worker against Redis over `rediss://` with certificate verification, as with Upstash, through a TLS proxy the test controls. Upstash refuses `CLIENT KILL`, so the disconnect is injected at the network layer.

**The scenario:**

1. The proxy drops every TLS connection abruptly and refuses reconnects for 3 seconds.
2. Ten events are accepted during the outage, and none of them is dispatched while Redis is unreachable.
3. A second short drop follows right after recovery.

**The result:**

- All 30 events were delivered with exactly one HTTP request each, and no open work remained.
- The worker fiber kept running.
- The proxy recorded new TLS connections after the outage.
- Bun's Redis client queued commands while offline and reconnected without a worker restart.

A certificate is generated per run and never committed. The test process trusts it through `NODE_EXTRA_CA_CERTS`.

## Remaining external checks

- **AIR-1859** requires actual provider sandbox deliveries and external tunnel isolation checks.
- **AIR-1871**: all 16 Linear scenarios now have evidence, including the Redis TLS disconnect above. A sustained-load run on the target host (memory, storage growth, pool usage and Redis request count) is still outstanding.
- **AIR-1872** has a local fresh deployment rehearsal. Validate external TLS services, production credentials, backups and monitoring in the target environment.
- **AIR-1874** has a local rollback rehearsal. A live pilot, provider endpoint inventory and verified count reduction are outstanding.
- **AIR-1875 and AIR-1876** include selected optional work on voice lifecycle events, overload isolation and failure recovery. Check the full optional scope before closing the issues.
