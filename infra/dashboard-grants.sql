-- Apply as the database owner after migrations. Login role: gateway_dashboard (the hosted dashboard's management API).
-- It can read operational metadata and run the one audited mutation ("Connect project"). It cannot read event
-- payloads, delivery bodies, payload blobs, app credentials or send intents, and it cannot delete anything.
BEGIN;
GRANT USAGE ON SCHEMA public, drizzle TO gateway_dashboard;
GRANT SELECT ON drizzle.__drizzle_migrations TO gateway_dashboard;

GRANT SELECT ON public.organizations, public.applications, public.provider_accounts, public.sources,
  public.subscriptions, public.subscription_versions, public.destinations, public.destination_limits,
  public.resource_ownership, public.inbound_aliases, public.event_grants, public.delivery_attempts,
  public.outbox, public.audit_log TO gateway_dashboard;

-- Events and deliveries without their payloads or signed bodies.
GRANT SELECT (id, source_id, provider_account_id, org_id, environment, external_key, native_type, event_type,
  occurred_at, received_at, raw_digest, normalized_digest, schema_version, routing_state, quarantine_reason)
  ON public.events TO gateway_dashboard;
GRANT SELECT (id, event_id, app_id, subscription_id, subscription_version_id, state, cycle, generation,
  attempt_count, due_at, delivered_at, last_error_code, created_at, rate_admitted_at, cycle_started_at)
  ON public.deliveries TO gateway_dashboard;

-- "Connect project": new application, destination, subscription and optional ownership grant, all audited.
GRANT INSERT ON public.applications, public.destinations, public.destination_limits, public.subscriptions,
  public.subscription_versions, public.resource_ownership, public.audit_log TO gateway_dashboard;
GRANT UPDATE (active_version_id) ON public.subscriptions TO gateway_dashboard;
-- Connect serializes on its organization and application rows with SELECT … FOR UPDATE, which PostgreSQL only
-- allows with UPDATE on at least one column. created_at is the least meaningful column to expose.
GRANT UPDATE (created_at) ON public.organizations, public.applications TO gateway_dashboard;
COMMIT;
