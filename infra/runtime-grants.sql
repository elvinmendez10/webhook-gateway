-- Apply as the database owner after migrations. Supply dedicated login roles gateway_api and gateway_worker.
BEGIN;
GRANT USAGE ON SCHEMA public, drizzle TO gateway_api, gateway_worker;
GRANT SELECT ON drizzle.__drizzle_migrations TO gateway_api, gateway_worker;
GRANT SELECT ON public.applications, public.sources, public.provider_accounts,
  public.send_intents, public.resource_ownership TO gateway_api, gateway_worker;
GRANT INSERT ON public.resource_ownership TO gateway_api, gateway_worker;

GRANT SELECT ON public.app_credentials TO gateway_api;
GRANT UPDATE (last_used_at) ON public.app_credentials TO gateway_api;
GRANT INSERT, UPDATE ON public.send_intents TO gateway_api;
GRANT INSERT, SELECT ON public.events, public.event_conflicts, public.outbox TO gateway_api;

GRANT SELECT ON public.inbound_aliases, public.subscriptions, public.subscription_versions,
  public.destinations, public.events, public.event_conflicts TO gateway_worker;
GRANT UPDATE (enabled) ON public.destinations TO gateway_worker;
GRANT UPDATE (routing_state, quarantine_reason) ON public.events TO gateway_worker;
GRANT SELECT, INSERT ON public.event_grants TO gateway_worker;
GRANT SELECT, INSERT, UPDATE ON public.destination_limits, public.deliveries,
  public.delivery_attempts, public.outbox TO gateway_worker;
GRANT INSERT ON public.audit_log TO gateway_worker;

-- PAYLOAD_STORE=postgres (Vercel): the API writes large payloads before acknowledging and discards a lost race;
-- the worker reads them, writes protected delivery bodies and sweeps orphans.
GRANT INSERT, DELETE, SELECT (ref) ON public.payload_blobs TO gateway_api;
GRANT SELECT, INSERT, DELETE ON public.payload_blobs TO gateway_worker;
COMMIT;
