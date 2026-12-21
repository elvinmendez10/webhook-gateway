CREATE TABLE "applications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"slug" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "applications_org_env_slug_key" UNIQUE("org_id","environment","slug"),
	CONSTRAINT "applications_scope_key" UNIQUE("id","org_id","environment"),
	CONSTRAINT "applications_environment_check" CHECK ("environment" in ('development', 'staging', 'production')),
	CONSTRAINT "applications_status_check" CHECK ("status" in ('active', 'suspended', 'disabled')),
	CONSTRAINT "applications_slug_check" CHECK ("slug" ~ '^[a-z0-9][a-z0-9-]{1,62}$')
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"org_id" uuid,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"safe_metadata" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"event_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"subscription_version_id" uuid NOT NULL,
	"body" text,
	"body_ref" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"cycle" integer DEFAULT 1 NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deliveries_event_subscription_key" UNIQUE("event_id","subscription_id"),
	CONSTRAINT "deliveries_state_check" CHECK ("state" in ('pending', 'leased', 'retry_scheduled', 'delivered', 'dead_lettered', 'paused', 'cancelled')),
	CONSTRAINT "deliveries_body_present_check" CHECK ("body" is not null or "body_ref" is not null),
	CONSTRAINT "deliveries_counters_check" CHECK ("cycle" >= 1 and "generation" >= 1 and "attempt_count" >= 0),
	CONSTRAINT "deliveries_lease_check" CHECK (("state" = 'leased') = ("lease_token" is not null and "lease_until" is not null)),
	CONSTRAINT "deliveries_delivered_check" CHECK (("state" = 'delivered') = ("delivered_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "delivery_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"delivery_id" uuid NOT NULL,
	"cycle" integer NOT NULL,
	"attempt_number" integer NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"outcome" text,
	"http_status" integer,
	"elapsed_ms" integer,
	"error_code" text,
	CONSTRAINT "delivery_attempts_number_key" UNIQUE("delivery_id","cycle","attempt_number"),
	CONSTRAINT "delivery_attempts_outcome_check" CHECK ("outcome" is null or "outcome" in ('delivered', 'retryable', 'dead_letter', 'paused', 'uncertain')),
	CONSTRAINT "delivery_attempts_status_check" CHECK ("http_status" is null or "http_status" between 100 and 599),
	CONSTRAINT "delivery_attempts_number_check" CHECK ("cycle" >= 1 and "attempt_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "destinations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"app_id" uuid NOT NULL,
	"approved_host" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "destinations_app_host_key" UNIQUE("app_id","approved_host"),
	CONSTRAINT "destinations_app_key" UNIQUE("id","app_id"),
	CONSTRAINT "destinations_host_check" CHECK ("approved_host" = lower("approved_host") and "approved_host" !~ '[/:@\s]')
);
--> statement-breakpoint
CREATE TABLE "event_conflicts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"event_id" uuid NOT NULL,
	"new_digest" text NOT NULL,
	"restricted_payload_ref" text,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_grants" (
	"event_id" uuid,
	"app_id" uuid,
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"projection_policy" text DEFAULT 'standard' NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_grants_pkey" PRIMARY KEY("event_id","app_id")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"source_id" uuid NOT NULL,
	"provider_account_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"external_key" text NOT NULL,
	"native_type" text,
	"event_type" text,
	"occurred_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"raw_digest" text NOT NULL,
	"normalized_digest" text,
	"raw_payload" bytea,
	"payload_ref" text,
	"schema_version" integer NOT NULL,
	"routing_state" text DEFAULT 'pending' NOT NULL,
	"quarantine_reason" text,
	CONSTRAINT "events_source_external_key" UNIQUE("source_id","external_key"),
	CONSTRAINT "events_scope_key" UNIQUE("id","org_id","environment"),
	CONSTRAINT "events_routing_state_check" CHECK ("routing_state" in ('pending', 'routed', 'awaiting_owner', 'quarantined')),
	CONSTRAINT "events_payload_present_check" CHECK ("raw_payload" is not null or "payload_ref" is not null),
	CONSTRAINT "events_raw_digest_check" CHECK ("raw_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "events_quarantine_reason_check" CHECK (("routing_state" = 'quarantined') = ("quarantine_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "inbound_aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_account_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"app_id" uuid NOT NULL,
	"address" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbound_aliases_address_key" UNIQUE("provider_account_id","address"),
	CONSTRAINT "inbound_aliases_address_check" CHECK ("address" = lower("address") and "address" like '%_@_%')
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"kind" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"dispatch_version" integer DEFAULT 1 NOT NULL,
	"relay_token" uuid,
	"relay_lease_until" timestamp with time zone,
	"next_dispatch_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_entity_generation_key" UNIQUE("kind","entity_id","generation"),
	CONSTRAINT "outbox_kind_check" CHECK ("kind" in ('route_event', 'deliver')),
	CONSTRAINT "outbox_versions_check" CHECK ("generation" >= 1 and "dispatch_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "provider_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"provider" text NOT NULL,
	"external_account_ref" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_accounts_scoped_key" UNIQUE("org_id","environment","provider","external_account_ref"),
	CONSTRAINT "provider_accounts_scope_key" UNIQUE("id","org_id","environment"),
	CONSTRAINT "provider_accounts_environment_check" CHECK ("environment" in ('development', 'staging', 'production')),
	CONSTRAINT "provider_accounts_provider_check" CHECK ("provider" ~ '^[a-z][a-z0-9-]{1,31}$')
);
--> statement-breakpoint
CREATE TABLE "replay_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"app_id" uuid NOT NULL,
	"subscription_id" uuid,
	"delivery_id" uuid,
	"idempotency_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"cycle" integer NOT NULL,
	"reason" text NOT NULL,
	"requested_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "replay_requests_idempotency_key" UNIQUE("app_id","idempotency_key"),
	CONSTRAINT "replay_requests_cycle_check" CHECK ("cycle" >= 2)
);
--> statement-breakpoint
CREATE TABLE "resource_ownership" (
	"provider_account_id" uuid,
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"resource_kind" text,
	"external_resource_id" text,
	"app_id" uuid NOT NULL,
	"send_intent_id" uuid,
	"confirmed_by" text NOT NULL,
	"bound_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_ownership_pkey" PRIMARY KEY("provider_account_id","resource_kind","external_resource_id"),
	CONSTRAINT "resource_ownership_confirmed_by_check" CHECK ("confirmed_by" in ('correlation_token', 'trusted_send_response', 'operator_grant'))
);
--> statement-breakpoint
CREATE TABLE "send_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"app_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"provider_account_id" uuid NOT NULL,
	"request_key" text NOT NULL,
	"provider_email_id" text,
	"correlation_token_digest" text NOT NULL CONSTRAINT "send_intents_token_digest_key" UNIQUE,
	"state" text DEFAULT 'created' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "send_intents_request_key" UNIQUE("app_id","request_key"),
	CONSTRAINT "send_intents_email_binding_key" UNIQUE("provider_account_id","provider_email_id"),
	CONSTRAINT "send_intents_state_check" CHECK ("state" in ('created', 'bound', 'failed', 'expired')),
	CONSTRAINT "send_intents_digest_check" CHECK ("correlation_token_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_account_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"public_id" text NOT NULL CONSTRAINT "sources_public_id_key" UNIQUE,
	"secret_ref" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"upstream_endpoint_id" text,
	"enabled_types" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sources_account_key" UNIQUE("id","provider_account_id"),
	CONSTRAINT "sources_scope_key" UNIQUE("id","org_id","environment"),
	CONSTRAINT "sources_status_check" CHECK ("status" in ('active', 'disabled')),
	CONSTRAINT "sources_public_id_check" CHECK ("public_id" ~ '^src_[A-Za-z0-9]{16,48}$')
);
--> statement-breakpoint
CREATE TABLE "subscription_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"subscription_id" uuid NOT NULL,
	"app_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"destination_id" uuid NOT NULL,
	"url" text NOT NULL,
	"filter_json" jsonb DEFAULT '{}' NOT NULL,
	"projection" text DEFAULT 'standard' NOT NULL,
	"secret_ref" text NOT NULL,
	"retry_policy" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscription_versions_revision_key" UNIQUE("subscription_id","revision"),
	CONSTRAINT "subscription_versions_subscription_key" UNIQUE("id","subscription_id"),
	CONSTRAINT "subscription_versions_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "subscription_versions_url_check" CHECK ("url" ~ '^https://')
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"app_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"source_id" uuid NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"active_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriptions_app_key" UNIQUE("id","app_id")
);
--> statement-breakpoint
CREATE INDEX "audit_log_org_time_idx" ON "audit_log" ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "deliveries_due_idx" ON "deliveries" ("state","due_at") WHERE "state" in ('pending', 'retry_scheduled');--> statement-breakpoint
CREATE INDEX "deliveries_active_lease_idx" ON "deliveries" ("lease_until") WHERE "state" = 'leased';--> statement-breakpoint
CREATE INDEX "deliveries_app_idx" ON "deliveries" ("app_id","created_at");--> statement-breakpoint
CREATE INDEX "event_grants_app_idx" ON "event_grants" ("app_id","granted_at");--> statement-breakpoint
CREATE INDEX "events_account_type_time_idx" ON "events" ("provider_account_id","event_type","received_at");--> statement-breakpoint
CREATE INDEX "events_routing_time_idx" ON "events" ("routing_state","received_at");--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "outbox" ("available_at") WHERE "completed_at" is null;--> statement-breakpoint
CREATE INDEX "resource_ownership_app_idx" ON "resource_ownership" ("app_id");--> statement-breakpoint
CREATE INDEX "subscriptions_source_idx" ON "subscriptions" ("source_id");--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_grant_fk" FOREIGN KEY ("event_id","app_id") REFERENCES "event_grants"("event_id","app_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_subscription_app_fk" FOREIGN KEY ("subscription_id","app_id") REFERENCES "subscriptions"("id","app_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_version_fk" FOREIGN KEY ("subscription_version_id","subscription_id") REFERENCES "subscription_versions"("id","subscription_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_delivery_id_deliveries_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "destinations" ADD CONSTRAINT "destinations_app_scope_fk" FOREIGN KEY ("app_id","org_id","environment") REFERENCES "applications"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "event_conflicts" ADD CONSTRAINT "event_conflicts_event_id_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "event_grants" ADD CONSTRAINT "event_grants_event_scope_fk" FOREIGN KEY ("event_id","org_id","environment") REFERENCES "events"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "event_grants" ADD CONSTRAINT "event_grants_app_scope_fk" FOREIGN KEY ("app_id","org_id","environment") REFERENCES "applications"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_source_account_fk" FOREIGN KEY ("source_id","provider_account_id") REFERENCES "sources"("id","provider_account_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_source_scope_fk" FOREIGN KEY ("source_id","org_id","environment") REFERENCES "sources"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "inbound_aliases" ADD CONSTRAINT "inbound_aliases_account_scope_fk" FOREIGN KEY ("provider_account_id","org_id","environment") REFERENCES "provider_accounts"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "inbound_aliases" ADD CONSTRAINT "inbound_aliases_app_scope_fk" FOREIGN KEY ("app_id","org_id","environment") REFERENCES "applications"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "provider_accounts" ADD CONSTRAINT "provider_accounts_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "replay_requests" ADD CONSTRAINT "replay_requests_delivery_id_deliveries_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "deliveries"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "replay_requests" ADD CONSTRAINT "replay_requests_app_scope_fk" FOREIGN KEY ("app_id","org_id","environment") REFERENCES "applications"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "replay_requests" ADD CONSTRAINT "replay_requests_subscription_fk" FOREIGN KEY ("subscription_id","app_id") REFERENCES "subscriptions"("id","app_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "resource_ownership" ADD CONSTRAINT "resource_ownership_send_intent_id_send_intents_id_fkey" FOREIGN KEY ("send_intent_id") REFERENCES "send_intents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "resource_ownership" ADD CONSTRAINT "resource_ownership_account_scope_fk" FOREIGN KEY ("provider_account_id","org_id","environment") REFERENCES "provider_accounts"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "resource_ownership" ADD CONSTRAINT "resource_ownership_app_scope_fk" FOREIGN KEY ("app_id","org_id","environment") REFERENCES "applications"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "send_intents" ADD CONSTRAINT "send_intents_app_scope_fk" FOREIGN KEY ("app_id","org_id","environment") REFERENCES "applications"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "send_intents" ADD CONSTRAINT "send_intents_account_scope_fk" FOREIGN KEY ("provider_account_id","org_id","environment") REFERENCES "provider_accounts"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_account_scope_fk" FOREIGN KEY ("provider_account_id","org_id","environment") REFERENCES "provider_accounts"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "subscription_versions" ADD CONSTRAINT "subscription_versions_subscription_fk" FOREIGN KEY ("subscription_id","app_id") REFERENCES "subscriptions"("id","app_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "subscription_versions" ADD CONSTRAINT "subscription_versions_destination_fk" FOREIGN KEY ("destination_id","app_id") REFERENCES "destinations"("id","app_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_app_scope_fk" FOREIGN KEY ("app_id","org_id","environment") REFERENCES "applications"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_source_scope_fk" FOREIGN KEY ("source_id","org_id","environment") REFERENCES "sources"("id","org_id","environment") ON DELETE RESTRICT;