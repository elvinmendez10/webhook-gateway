# Pilot and rollback for Resend and ElevenLabs

The operator commands below run from a trusted checkout with a dedicated operator database login and the intended environment. They do not call provider APIs. Keep operator credentials outside the API and worker containers. Record the approved organization, environment, app, destination, provider account, source and rollback owner before changing traffic.

## Capture the Resend inventory

Use a trusted operator shell with `RESEND_API_KEY` supplied by the secret store. The command only calls [List Webhooks](https://resend.com/docs/api-reference/webhooks/list-webhooks). It omits URL paths, query strings and signing secrets. Treat the remaining hostnames, registration IDs and event selections as internal information.

Before switching any registration, capture a fresh baseline. Use a separate directory per account and migration. Keep the original file unchanged.

```sh
umask 077
mkdir -p .local
RUN=$(mktemp -d .local/resend.XXXXXXXX) &&
  bun run gw:inventory > "$RUN/before.json"
```

Confirm the account in the dashboard and preserve this directory securely through rollback. After the pilot switch and after each retirement, supply the Resend registration ID for the gateway (different from the gateway source ID). Use a fresh output filename each time.

```sh
bun run gw:inventory "$GATEWAY_REGISTRATION_ID" "$RUN/before.json" > "$RUN/pilot.json"
```

Exit 1 means the inventory could not be verified. Exit 2 writes the report but flags missing event selections. Stop retirement in either case. Review unknown events separately. Compare the host and endpoint hash with the intended registration. The comparison assumes one account and a single gateway covering every enabled event. A reduction in enabled registrations can include disabled endpoints. Only the net registration count measures removal. Confirm quota and account identity in the dashboard. Event selection alone does not establish ownership or prove delivery.

## Prepare the pilot

1. Inventory every upstream registration, its enabled events, signing-secret reference, destination and owner. Reconcile the active count with each provider dashboard. Retain the original URL, secret and event selection securely. Verify the [sandbox procedure](provider-onboarding.md), [deployment](self-hosting.md), backup recovery and local failure checks before moving any live traffic.
2. Deploy receivers that accept the gateway CloudEvents envelope and verify Standard Webhooks signatures. Legacy Svix receivers expecting a raw provider body require a separate gateway route. Keep the old route functional. During overlap, use one business-effect ledger shared by both paths or run the new receiver in shadow mode. Gateway delivery IDs alone cannot deduplicate across independent upstream endpoints.
3. For Resend, use the [send-intent API](local-development.md#app-api-wg-016) before sending, or send through the gateway. Account for previously sent messages still generating events. Caller-supplied project names and shared domains do not establish ownership. For ElevenLabs, verify the actual agent or voice owner in its workspace before granting a binding.
4. Create a source once per provider account and environment using `gw:bootstrap`. Reuse that source for all additional applications. If all Resend slots are occupied, test with a separate sandbox first. For the first live slot, prepare a reversible switch of an existing pilot registration or keep its current receiver as a forwarding bridge that preserves exact signed bytes and headers. Verify the same signing secret applies before using a bridge. Keep the previous receiver available throughout the rollback window.
5. Generate distinct subscription keys with `printf 'whsec_%s\n' "$(openssl rand -base64 32)"` in a protected shell. Install each key at the receiver and in the worker secret store. For the examples below use `SECRET_SUBSCRIPTIONS_PRODUCTION_PILOT_EMAIL` and `SECRET_SUBSCRIPTIONS_PRODUCTION_PILOT_CALLS`. Reload the worker before registration. Verify host ownership, DNS, egress restrictions and TLS independently. Only operators may approve hosts.

## Attach an application

Use the source public IDs, approved host and actual verified agent ID. The app is scoped to the source organization and environment. Registration takes effect immediately. Keep the pilot receiver in shadow mode until reconciliation passes.

```sh
bun run gw:subscribe --org "$ORG" --env production --app pilot --actor "$OPERATOR" \
  --source "$RESEND_SOURCE" --approved-host "$HOST" --url "https://$HOST/hooks/gateway-email" \
  --secret-ref subscriptions/production/pilot/email \
  --types com.resend.email.delivered,com.resend.email.bounced

bun run gw:subscribe --org "$ORG" --env production --app pilot --actor "$OPERATOR" \
  --source "$ELEVEN_SOURCE" --approved-host "$HOST" --url "https://$HOST/hooks/gateway-calls" \
  --secret-ref subscriptions/production/pilot/calls --agent "$AGENT_ID" \
  --types com.elevenlabs.post_call_transcription,com.elevenlabs.call_initiation_failure
```

Subscribe to audio only after approving retention, storage capacity and receiver access. Voice lifecycle events use a separate `--voice` binding. A new registration rejects duplicate targets, conflicting resource ownership and signing references that resolve to a previously used subscription environment variable. Record the returned subscription ID and revision ID. Check status before retrying an interrupted registration.

## Reconcile and switch

Send controlled examples for both the pilot and an unrelated app. Compare provider delivery history, gateway event IDs, owner grants, attempt outcomes and committed business effects. For audio and transcript from one conversation expect two independent events. Confirm identical redelivery changes application state once. Stop if any unowned data is delivered, an expected event is missing, the backlog grows without recovery, or the old path cannot be restored.

Enable gateway effects for one app at a time. Check late events from older sends before retiring that app's legacy path. Record endpoint counts before and after each change. Retire redundant registrations only after the owner confirms reconciliation and the rollback window closes. Preserve audit evidence without payloads or keys.

## Roll back one subscription

Restore the legacy receiver and its effect handling first. If a provider registration was edited, restore its previous URL, selection and signing configuration. Keep the shared gateway source enabled for other apps. Set the variables below to the pilot's exact subscription ID and matching source public ID.

```sh
bun run gw:cutover --env production --app pilot --subscription "$SUB" --source "$SOURCE"
bun run gw:cutover --env production --app pilot --subscription "$SUB" --source "$SOURCE" \
  --action pause --actor "$OPERATOR"
```

A pause stops new claims. Requests already in flight can finish. Existing queued deliveries wait for resume. **Events routed while paused do not automatically backfill.** An event with no matching subscription becomes ignored. Reposting identical bytes can resolve to a duplicate. Reconcile that interval through the original provider delivery history and the legacy handler's idempotent recovery path. Replay existing eligible gateway deliveries using the [replay procedure](replay-and-revoke.md). Record any gap before resuming.

After reconciliation, repeat the pause command with `--action resume`. Suspended apps, disabled destinations and inactive sources cannot resume. Recheck status, send a fresh canary and inspect delivery history. Every actual state change writes an audit row. Repeating the same action leaves state unchanged.
