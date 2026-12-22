# Test provider webhooks through a development tunnel

Use isolated development accounts with a free webhook slot and synthetic call and email content. Leave all existing production endpoints enabled. A successful test here proves durable receipt. Delivery to an app also requires an owner binding, subscription and worker.

## Start locally

Follow [local setup](local-development.md) through migrations. Stop any other API process using these ports. Use the default loopback listeners, a development database, a dedicated payload directory and fresh development keys. Run these commands once per sandbox from the repository root.

```sh
bun run gw:bootstrap --org Sandbox --env development --app pilot \
  --provider resend --account resend-dev --secret-ref resend/dev/webhook
bun run gw:bootstrap --org Sandbox --env development --app pilot \
  --provider elevenlabs --account elevenlabs-dev --secret-ref elevenlabs/dev/webhook
```

Copy the two public IDs beginning with `src_` from the printed URLs. The source UUIDs are internal. Reuse the same IDs across restarts. Repeating bootstrap creates new sources.

```sh
export RESEND_ID='src_REPLACE_WITH_RESEND_ID'
export ELEVEN_ID='src_REPLACE_WITH_ELEVENLABS_ID'
bun run gw:sandbox "$RESEND_ID" "$ELEVEN_ID"
```

In a second terminal, check `curl -fsS http://127.0.0.1:3000/health/ready`. Confirm PostgreSQL and Redis bind only to loopback with `bun run infra:status`. Check the startup log for sandbox port 3099. Only forward this port. The regular API on 3000 also serves app requests. Management on 3001, PostgreSQL on 5432 and Redis on 6379 must remain private.

## Register the endpoints

Use a temporary [Cloudflare Quick Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/) for synthetic data only. Disable request capture if using another tunnel. Never use a tunnel that modifies request bodies or removes signature headers.

```sh
cloudflared tunnel --url http://127.0.0.1:3099
```

Set `BASE` to the printed HTTPS origin without a trailing slash in a terminal with both IDs exported. Run the isolation check before registering either endpoint. It expects 404 for GET requests to health and webhook paths and POST requests to management, send intents and swapped provider IDs. It rejects redirects. Stop the tunnel on failure and inspect the forwarding configuration. Confirm separately that there are no additional TCP forwards.

```sh
bun run gw:sandbox:check "$BASE" "$RESEND_ID" "$ELEVEN_ID"
```

1. In [Resend Webhooks](https://resend.com/docs/dashboard/webhooks/introduction), register `$BASE/hooks/resend/$RESEND_ID` for email delivery events. Put its endpoint signing secret in the ignored root `.env` as `SECRET_RESEND_DEV_WEBHOOK`.
2. In the isolated ElevenLabs workspace, configure [post-call webhooks](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks) with HMAC authentication at `$BASE/hooks/elevenlabs/$ELEVEN_ID`. Set `SECRET_ELEVENLABS_DEV_WEBHOOK` to the signing secret. Use a test agent and enable transcription. Enable audio only for an approved synthetic recording.
3. Restart the sandbox command with the same IDs to reload secrets. Keep the tunnel running. Run `bun run gw:sandbox:check "$BASE" "$RESEND_ID" "$ELEVEN_ID" --registered` to repeat isolation checks and require HTTP 401 for unsigned POSTs to both registered URLs. A tunnel returning 404 for every request fails this step. Never supply provider API keys as webhook secrets.
4. Send a test email to a controlled inbox and complete a test agent conversation. Check each provider's delivery history for HTTP 200 and the gateway log for an event committed with status `accepted`. Match each request ID and internal event ID to the corresponding provider. Confirm separate audio and transcription records if both were enabled.
5. Replay an identical delivery where supported. Expect `duplicate` and one event row. Record UTC time, provider, type, outcome and event ID in the rollout checklist. Omit signatures, transcripts, recordings and recipient details.

Inspect only safe metadata in the development database.

```sql
SELECT e.id, e.native_type, e.received_at, e.routing_state, e.quarantine_reason
FROM events e
WHERE e.received_at > now() - interval '30 minutes'
ORDER BY e.received_at DESC;
```

## Troubleshooting and shutdown

| Result                          | Action                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No request or tunnel error      | Check the current HTTPS origin and local listener. Quick Tunnel hostnames change on restart. Recheck endpoint enabled status and event selections.                                                       |
| 401                             | Verify the source-specific signing secret, system clock and unmodified bytes. Preserve all Svix headers or ElevenLabs-Signature. During rotation list current then previous secret separated by a space. |
| 404                             | Verify the provider, public ID, source status and sandbox argument order.                                                                                                                                |
| 413                             | Compare the encoded body size with the proxy limit and provider cap. Audio includes base64 overhead.                                                                                                     |
| 503                             | Check source secrets, database schema, free disk space and overload. Restore service before replay. Redis downtime delays forwarding but should allow durable receipt.                                   |
| 200 with quarantine or conflict | Inspect the reason and event identity before any replay. Acknowledgement alone does not authorize delivery. Check ownership separately if the worker quarantines an accepted event.                      |

Check each provider's delivery history after an outage. Retry policies differ and repeated failures can disable endpoints. Restore the underlying dependency, re-enable the sandbox endpoint if needed and reconcile missing events. Never assume all missed events will be retried automatically.

Disable or remove only the temporary sandbox registrations before stopping the tunnel. Then stop the sandbox API and remove temporary signing secrets. Keep production migration and rollback separate from these checks.

## GitHub (WG-042)

GitHub webhooks go through the same gateway path as the other providers. Use one source per GitHub organization, App or repository group and per environment.

1. Create the source: `bun run gw:bootstrap --org <name> --env <env> --app <slug> --provider github --account <github-org> --secret-ref github/<env>/webhook`.
2. In GitHub, open **Settings → Webhooks → Add webhook** (repository or organization) or the App's webhook settings.
   - **Payload URL:** `$BASE/hooks/github/<src_…>`
   - **Content type:** `application/json`
   - **Secret:** a random value, stored as `SECRET_GITHUB_<ENV>_WEBHOOK`.
   - **Events:** only the ones you need.
3. Bind ownership with `gw:subscribe`, using exactly one of these flags:
   - `--github-repository <repository.id>`
   - `--github-organization <organization.id>`
   - `--github-installation <installation.id>`

   Use the numeric ids from the payload; names can change. Event types look like `com.github.<event>[.<action>]`, for example `com.github.pull_request.opened`.

**Behaviour:**

- **Verification:** `X-Hub-Signature-256` is checked in constant time over the raw body. The legacy SHA-1 header is ignored.
- **Replays:** GitHub sends no timestamp. A replayed capture or a redelivery with the same `X-GitHub-Delivery` GUID is a duplicate and is never routed twice.
- **Retries:** GitHub does not retry failed deliveries automatically; redelivery is manual. Its docs don't say whether a redelivery keeps the GUID, so consumers should also deduplicate on a business key.
- **Ownership:**
  - Events carry repository, organization and installation hints, and an app can be bound at any one of those levels.
  - Two different owners for one event are quarantined as `binding_conflict`.
  - Events with none of those ids, such as `ping`, need an explicit grant and are never broadcast.
- **Size:** payloads are capped at 25 MB, matching GitHub's own limit.

## Upstream retries and alerts (WG-019)

The gateway answers 200 only after the event and its work are committed. It answers 503 when storage is unavailable, so a provider retry is always safe: the event identity deduplicates it.

**Resend** retries a failed delivery after 5 seconds, 5 minutes, 30 minutes, 2 hours, 5 hours, 10 hours and 10 hours. Repeated failures can disable the endpoint.

**ElevenLabs:**

- **Retries are off by default.** Enable them on the workspace webhook. The webhook can't be edited after creation, so if the option is only offered at creation, recreate it.
- **What it retries:** server and network failures, 408 and 429. Most other 4xx responses are terminal.
- **Limits:** its docs describe increasing delays and at most 100 pending retries per webhook. Audio over 50 MiB is attempted once, and queued audio retries share a 400 MiB aggregate limit.
- **Check after setup:** confirm the actual retry setting and history in the ElevenLabs dashboard.

**GitHub** does not retry automatically. Redeliver from the webhook's "Recent deliveries" page.

**Alerts** (all visible in the dashboard, `bun run gw:dashboard`):

- **Source silent:** a source's "last event" is older than its normal traffic gap. The provider may have disabled the endpoint.
- **Quarantine rising:** a source's quarantined count climbs. Ownership bindings are missing, or a provider schema changed.
- **Upstream failing:** check each provider's own delivery log weekly during the pilot. Resend: **Webhooks → endpoint → Deliveries**. ElevenLabs: the webhook's delivery history. A string of failures there means the gateway was unreachable.
- **Gateway alerts:** the gateway's own `stalled_work` and `circuit_opened` log alerts cover the downstream side.
