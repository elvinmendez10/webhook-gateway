/**
 * WG-007 (AIR-1840): PostgreSQL schema (Drizzle ORM 1.0.0-rc.6, Bun SQL driver).
 *
 * Invariants enforced by the database itself:
 * - Tenant scope: every child row carries (org_id, environment) or reaches its parent through a
 *   composite foreign key, so no reference can cross an organization or environment boundary.
 * - An event's source and provider account must match (composite FK events → sources).
 * - Authorization: a delivery can only exist for an app that holds a grant for that event
 *   (composite FK deliveries → event_grants), and only through that app's own subscription.
 * - Idempotency: one logical event per (source, external_key); one delivery per (event, subscription);
 *   one attempt per (delivery, cycle, attempt_number); one outbox row per (kind, entity, generation).
 * - No destructive deletes of referenced rows (ON DELETE RESTRICT everywhere).
 * - Explicit CHECK constraints on every state column.
 *
 * Relations (drizzle RC `defineRelations`) are added with the repositories; legacy relation APIs are never used.
 */
import { sql } from "drizzle-orm"
import {
	bigint,
	boolean,
	bytea,
	check,
	foreignKey,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	unique,
	uuid,
} from "drizzle-orm/pg-core"

const id = () => uuid("id").primaryKey().defaultRandom()
const createdAt = () => timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow()
const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" })
const ENVIRONMENTS = sql`('development', 'staging', 'production')`
const inList = (values: ReadonlyArray<string>) => sql.raw(`(${values.map((v) => `'${v}'`).join(", ")})`)

export const SOURCE_STATUSES = ["active", "deprecated", "disabled"] as const
export const APPLICATION_STATUSES = ["active", "suspended", "disabled"] as const
/** created → sending → bound | failed | uncertain (provider outcome unknown; same-key retry or reconcile). */
export const SEND_INTENT_STATES = ["created", "sending", "bound", "uncertain", "failed", "expired"] as const
export const APP_CREDENTIAL_STATUSES = ["active", "revoked"] as const
export const BINDING_CONFIRMATIONS = ["correlation_token", "trusted_send_response", "operator_grant"] as const
/** pending → routed | ignored (no matching subscription) | unresolved (owner not found in time) | quarantined (conflict/unknown). */
export const ROUTING_STATES = ["pending", "routed", "ignored", "unresolved", "quarantined"] as const
/** WG-025 state machine: pending → processing → delivered | retrying | dead_letter; pending/retrying → cancelled. */
export const DELIVERY_STATES = ["pending", "processing", "retrying", "delivered", "dead_letter", "cancelled"] as const
export const ATTEMPT_OUTCOMES = ["delivered", "retryable", "dead_letter", "paused", "uncertain"] as const
export const OUTBOX_KINDS = ["route_event", "deliver"] as const

// ---- Tenancy ---------------------------------------------------------------------------------------

export const organizations = pgTable("organizations", {
	id: id(),
	name: text("name").notNull(),
	createdAt: createdAt(),
})

export const applications = pgTable(
	"applications",
	{
		id: id(),
		orgId: uuid("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "restrict" }),
		environment: text("environment").notNull(),
		slug: text("slug").notNull(),
		status: text("status").notNull().default("active"),
		createdAt: createdAt(),
	},
	(t) => [
		unique("applications_org_env_slug_key").on(t.orgId, t.environment, t.slug),
		unique("applications_scope_key").on(t.id, t.orgId, t.environment),
		check("applications_environment_check", sql`${t.environment} in ${ENVIRONMENTS}`),
		check("applications_status_check", sql`${t.status} in ${inList(APPLICATION_STATUSES)}`),
		check("applications_slug_check", sql`${t.slug} ~ '^[a-z0-9][a-z0-9-]{1,62}$'`),
	],
)

export const providerAccounts = pgTable(
	"provider_accounts",
	{
		id: id(),
		orgId: uuid("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "restrict" }),
		environment: text("environment").notNull(),
		provider: text("provider").notNull(),
		externalAccountRef: text("external_account_ref").notNull(),
		/** SecretStore reference of the provider API key used by the optional sending wrapper (WG-016). */
		apiKeyRef: text("api_key_ref"),
		createdAt: createdAt(),
	},
	(t) => [
		unique("provider_accounts_scoped_key").on(t.orgId, t.environment, t.provider, t.externalAccountRef),
		unique("provider_accounts_scope_key").on(t.id, t.orgId, t.environment),
		check("provider_accounts_environment_check", sql`${t.environment} in ${ENVIRONMENTS}`),
		check("provider_accounts_provider_check", sql`${t.provider} ~ '^[a-z][a-z0-9-]{1,31}$'`),
	],
)

export const sources = pgTable(
	"sources",
	{
		id: id(),
		providerAccountId: uuid("provider_account_id").notNull(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		publicId: text("public_id").notNull().unique("sources_public_id_key"),
		secretRef: text("secret_ref").notNull(),
		status: text("status").notNull().default("active"),
		upstreamEndpointId: text("upstream_endpoint_id"),
		enabledTypes: text("enabled_types").array(),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "sources_account_scope_fk",
			columns: [t.providerAccountId, t.orgId, t.environment],
			foreignColumns: [providerAccounts.id, providerAccounts.orgId, providerAccounts.environment],
		}).onDelete("restrict"),
		unique("sources_account_key").on(t.id, t.providerAccountId),
		unique("sources_scope_key").on(t.id, t.orgId, t.environment),
		check("sources_status_check", sql`${t.status} in ${inList(SOURCE_STATUSES)}`),
		check("sources_public_id_check", sql`${t.publicId} ~ '^src_[A-Za-z0-9]{16,48}$'`),
	],
)

/**
 * Application API keys (WG-016 app-facing endpoints). Format: gwk_<12-char public prefix>_<secret>.
 * Only the SHA-256 digest is stored; the plaintext is shown once at creation.
 */
export const appCredentials = pgTable(
	"app_credentials",
	{
		id: id(),
		appId: uuid("app_id").notNull(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		keyPrefix: text("key_prefix").notNull().unique("app_credentials_prefix_key"),
		keyDigest: text("key_digest").notNull(),
		status: text("status").notNull().default("active"),
		createdAt: createdAt(),
		revokedAt: tstz("revoked_at"),
		lastUsedAt: tstz("last_used_at"),
	},
	(t) => [
		foreignKey({
			name: "app_credentials_app_scope_fk",
			columns: [t.appId, t.orgId, t.environment],
			foreignColumns: [applications.id, applications.orgId, applications.environment],
		}).onDelete("restrict"),
		check("app_credentials_status_check", sql`${t.status} in ${inList(APP_CREDENTIAL_STATUSES)}`),
		check("app_credentials_digest_check", sql`${t.keyDigest} ~ '^[0-9a-f]{64}$'`),
		check("app_credentials_revoked_check", sql`(${t.status} = 'revoked') = (${t.revokedAt} is not null)`),
	],
)

// ---- Ownership -------------------------------------------------------------------------------------

export const sendIntents = pgTable(
	"send_intents",
	{
		id: id(),
		appId: uuid("app_id").notNull(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		providerAccountId: uuid("provider_account_id").notNull(),
		requestKey: text("request_key").notNull(),
		providerEmailId: text("provider_email_id"),
		correlationTokenDigest: text("correlation_token_digest").notNull().unique("send_intents_token_digest_key"),
		state: text("state").notNull().default("created"),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "send_intents_app_scope_fk",
			columns: [t.appId, t.orgId, t.environment],
			foreignColumns: [applications.id, applications.orgId, applications.environment],
		}).onDelete("restrict"),
		foreignKey({
			name: "send_intents_account_scope_fk",
			columns: [t.providerAccountId, t.orgId, t.environment],
			foreignColumns: [providerAccounts.id, providerAccounts.orgId, providerAccounts.environment],
		}).onDelete("restrict"),
		unique("send_intents_request_key").on(t.appId, t.requestKey),
		unique("send_intents_email_binding_key").on(t.providerAccountId, t.providerEmailId),
		check("send_intents_state_check", sql`${t.state} in ${inList(SEND_INTENT_STATES)}`),
		check("send_intents_digest_check", sql`${t.correlationTokenDigest} ~ '^[0-9a-f]{64}$'`),
	],
)

/** Trusted resource → owner mappings (core ResourceBinding). One owner per provider resource. */
export const resourceOwnership = pgTable(
	"resource_ownership",
	{
		providerAccountId: uuid("provider_account_id").notNull(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		resourceKind: text("resource_kind").notNull(),
		externalResourceId: text("external_resource_id").notNull(),
		appId: uuid("app_id").notNull(),
		sendIntentId: uuid("send_intent_id").references(() => sendIntents.id, { onDelete: "restrict" }),
		confirmedBy: text("confirmed_by").notNull(),
		boundAt: tstz("bound_at").notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ name: "resource_ownership_pkey", columns: [t.providerAccountId, t.resourceKind, t.externalResourceId] }),
		foreignKey({
			name: "resource_ownership_account_scope_fk",
			columns: [t.providerAccountId, t.orgId, t.environment],
			foreignColumns: [providerAccounts.id, providerAccounts.orgId, providerAccounts.environment],
		}).onDelete("restrict"),
		foreignKey({
			name: "resource_ownership_app_scope_fk",
			columns: [t.appId, t.orgId, t.environment],
			foreignColumns: [applications.id, applications.orgId, applications.environment],
		}).onDelete("restrict"),
		check("resource_ownership_confirmed_by_check", sql`${t.confirmedBy} in ${inList(BINDING_CONFIRMATIONS)}`),
		index("resource_ownership_app_idx").on(t.appId),
	],
)

/** Approved inbound recipient addresses (email.received routing). */
export const inboundAliases = pgTable(
	"inbound_aliases",
	{
		id: id(),
		providerAccountId: uuid("provider_account_id").notNull(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		appId: uuid("app_id").notNull(),
		address: text("address").notNull(),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "inbound_aliases_account_scope_fk",
			columns: [t.providerAccountId, t.orgId, t.environment],
			foreignColumns: [providerAccounts.id, providerAccounts.orgId, providerAccounts.environment],
		}).onDelete("restrict"),
		foreignKey({
			name: "inbound_aliases_app_scope_fk",
			columns: [t.appId, t.orgId, t.environment],
			foreignColumns: [applications.id, applications.orgId, applications.environment],
		}).onDelete("restrict"),
		unique("inbound_aliases_address_key").on(t.providerAccountId, t.address),
		check("inbound_aliases_address_check", sql`${t.address} = lower(${t.address}) and ${t.address} like '%_@_%'`),
	],
)

// ---- Subscriptions ---------------------------------------------------------------------------------

export const destinations = pgTable(
	"destinations",
	{
		id: id(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		appId: uuid("app_id").notNull(),
		approvedHost: text("approved_host").notNull(),
		enabled: boolean("enabled").notNull().default(true),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "destinations_app_scope_fk",
			columns: [t.appId, t.orgId, t.environment],
			foreignColumns: [applications.id, applications.orgId, applications.environment],
		}).onDelete("restrict"),
		unique("destinations_app_host_key").on(t.appId, t.approvedHost),
		unique("destinations_app_key").on(t.id, t.appId),
		check("destinations_host_check", sql`${t.approvedHost} = lower(${t.approvedHost}) and ${t.approvedHost} !~ '[/:@\\s]'`),
	],
)

export const BREAKER_STATES = ["closed", "open", "half_open"] as const

/**
 * WG-028 (AIR-1865): per-destination isolation, enforced in PostgreSQL across every worker replica. A delivery
 * claim locks its destination's row FOR UPDATE, so the checks below are atomic and serialized per destination:
 * - concurrency: unexpired `processing` claims for the destination < max_concurrency (1 while half-open);
 * - throughput: evenly spaced send slots (GCRA, no burst), interval = 1s / rate_per_second; a delivery over the
 *   rate reserves the next slot (deliveries.rate_admitted_at) and is rescheduled to it, so a backlog drains at
 *   the configured rate instead of spinning;
 * - circuit breaker: failure_threshold consecutive network/5xx failures open it for cool_down_ms; then one
 *   half-open probe decides between closed (success) and open again (failure).
 * Deferred deliveries keep their attempt count: no HTTP attempt is consumed while waiting.
 */
export const destinationLimits = pgTable(
	"destination_limits",
	{
		destinationId: uuid("destination_id")
			.primaryKey()
			.references(() => destinations.id, { onDelete: "restrict" }),
		maxConcurrency: integer("max_concurrency").notNull().default(3),
		ratePerSecond: integer("rate_per_second").notNull().default(5),
		nextSlotAt: tstz("next_slot_at").notNull().defaultNow(),
		/** Start time of the latest admitted send: actual starts are never closer than 1/rate. */
		lastAdmittedAt: tstz("last_admitted_at"),
		breakerState: text("breaker_state").notNull().default("closed"),
		consecutiveFailures: integer("consecutive_failures").notNull().default(0),
		failureThreshold: integer("failure_threshold").notNull().default(5),
		coolDownMs: integer("cool_down_ms").notNull().default(60_000),
		openUntil: tstz("open_until"),
	},
	(t) => [
		check("destination_limits_state_check", sql`${t.breakerState} in ${inList(BREAKER_STATES)}`),
		check(
			"destination_limits_values_check",
			sql`${t.maxConcurrency} >= 1 and ${t.ratePerSecond} >= 1 and ${t.failureThreshold} >= 1 and ${t.coolDownMs} >= 1000`,
		),
		check("destination_limits_open_check", sql`(${t.breakerState} = 'open') = (${t.openUntil} is not null)`),
	],
)

export const subscriptions = pgTable(
	"subscriptions",
	{
		id: id(),
		appId: uuid("app_id").notNull(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		sourceId: uuid("source_id").notNull(),
		enabled: boolean("enabled").notNull().default(true),
		/**
		 * FK (active_version_id, id) → subscription_versions(id, subscription_id) is created in a custom migration
		 * (circular table reference); it guarantees the active version belongs to this subscription.
		 */
		activeVersionId: uuid("active_version_id"),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "subscriptions_app_scope_fk",
			columns: [t.appId, t.orgId, t.environment],
			foreignColumns: [applications.id, applications.orgId, applications.environment],
		}).onDelete("restrict"),
		foreignKey({
			name: "subscriptions_source_scope_fk",
			columns: [t.sourceId, t.orgId, t.environment],
			foreignColumns: [sources.id, sources.orgId, sources.environment],
		}).onDelete("restrict"),
		unique("subscriptions_app_key").on(t.id, t.appId),
		index("subscriptions_source_idx").on(t.sourceId),
	],
)

/** Immutable: a version is never updated; changes create a new revision. */
export const subscriptionVersions = pgTable(
	"subscription_versions",
	{
		id: id(),
		subscriptionId: uuid("subscription_id").notNull(),
		appId: uuid("app_id").notNull(),
		revision: integer("revision").notNull(),
		destinationId: uuid("destination_id").notNull(),
		url: text("url").notNull(),
		filterJson: jsonb("filter_json")
			.notNull()
			.default(sql`'{}'::jsonb`),
		projection: text("projection").notNull().default("standard"),
		secretRef: text("secret_ref").notNull(),
		retryPolicy: jsonb("retry_policy")
			.notNull()
			.default(sql`'{}'::jsonb`),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "subscription_versions_subscription_fk",
			columns: [t.subscriptionId, t.appId],
			foreignColumns: [subscriptions.id, subscriptions.appId],
		}).onDelete("restrict"),
		foreignKey({
			name: "subscription_versions_destination_fk",
			columns: [t.destinationId, t.appId],
			foreignColumns: [destinations.id, destinations.appId],
		}).onDelete("restrict"),
		unique("subscription_versions_revision_key").on(t.subscriptionId, t.revision),
		unique("subscription_versions_subscription_key").on(t.id, t.subscriptionId),
		check("subscription_versions_revision_check", sql`${t.revision} >= 1`),
		check("subscription_versions_url_check", sql`${t.url} ~ '^https://'`),
	],
)

// ---- Events ----------------------------------------------------------------------------------------

export const events = pgTable(
	"events",
	{
		id: id(),
		sourceId: uuid("source_id").notNull(),
		providerAccountId: uuid("provider_account_id").notNull(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		externalKey: text("external_key").notNull(),
		nativeType: text("native_type"),
		eventType: text("event_type"),
		occurredAt: tstz("occurred_at"),
		receivedAt: tstz("received_at").notNull().defaultNow(),
		rawDigest: text("raw_digest").notNull(),
		normalizedDigest: text("normalized_digest"),
		rawPayload: bytea("raw_payload"),
		payloadRef: text("payload_ref"),
		schemaVersion: integer("schema_version").notNull(),
		routingState: text("routing_state").notNull().default("pending"),
		quarantineReason: text("quarantine_reason"),
	},
	(t) => [
		foreignKey({
			name: "events_source_account_fk",
			columns: [t.sourceId, t.providerAccountId],
			foreignColumns: [sources.id, sources.providerAccountId],
		}).onDelete("restrict"),
		foreignKey({
			name: "events_source_scope_fk",
			columns: [t.sourceId, t.orgId, t.environment],
			foreignColumns: [sources.id, sources.orgId, sources.environment],
		}).onDelete("restrict"),
		unique("events_source_external_key").on(t.sourceId, t.externalKey),
		unique("events_scope_key").on(t.id, t.orgId, t.environment),
		check("events_routing_state_check", sql`${t.routingState} in ${inList(ROUTING_STATES)}`),
		check("events_payload_present_check", sql`${t.rawPayload} is not null or ${t.payloadRef} is not null`),
		check("events_raw_digest_check", sql`${t.rawDigest} ~ '^[0-9a-f]{64}$'`),
		// A reason is mandatory for quarantined and unresolved events (it explains why nothing was delivered).
		check(
			"events_quarantine_reason_check",
			sql`${t.routingState} not in ('quarantined', 'unresolved') or ${t.quarantineReason} is not null`,
		),
		index("events_account_type_time_idx").on(t.providerAccountId, t.eventType, t.receivedAt),
		index("events_routing_time_idx").on(t.routingState, t.receivedAt),
	],
)

/** Same external key, different body: kept apart under restricted access, never re-routed. */
export const eventConflicts = pgTable(
	"event_conflicts",
	{
		id: id(),
		eventId: uuid("event_id")
			.notNull()
			.references(() => events.id, { onDelete: "restrict" }),
		newDigest: text("new_digest").notNull(),
		restrictedPayloadRef: text("restricted_payload_ref"),
		detectedAt: tstz("detected_at").notNull().defaultNow(),
	},
	(t) => [unique("event_conflicts_event_digest_key").on(t.eventId, t.newDigest)],
)

/** Authorization record: which apps may receive an event, with which projection. */
export const eventGrants = pgTable(
	"event_grants",
	{
		eventId: uuid("event_id").notNull(),
		appId: uuid("app_id").notNull(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		projectionPolicy: text("projection_policy").notNull().default("standard"),
		grantedAt: tstz("granted_at").notNull().defaultNow(),
		/** WG-029 emergency revoke: kept (deliveries reference it), but no new attempt or replay may use it. */
		revokedAt: tstz("revoked_at"),
	},
	(t) => [
		primaryKey({ name: "event_grants_pkey", columns: [t.eventId, t.appId] }),
		foreignKey({
			name: "event_grants_event_scope_fk",
			columns: [t.eventId, t.orgId, t.environment],
			foreignColumns: [events.id, events.orgId, events.environment],
		}).onDelete("restrict"),
		foreignKey({
			name: "event_grants_app_scope_fk",
			columns: [t.appId, t.orgId, t.environment],
			foreignColumns: [applications.id, applications.orgId, applications.environment],
		}).onDelete("restrict"),
		index("event_grants_app_idx").on(t.appId, t.grantedAt),
	],
)

// ---- Delivery --------------------------------------------------------------------------------------

export const deliveries = pgTable(
	"deliveries",
	{
		id: id(),
		eventId: uuid("event_id").notNull(),
		appId: uuid("app_id").notNull(),
		subscriptionId: uuid("subscription_id").notNull(),
		subscriptionVersionId: uuid("subscription_version_id").notNull(),
		/** Serialized projected body, fixed at creation; every attempt sends these exact bytes. */
		body: text("body"),
		bodyRef: text("body_ref"),
		state: text("state").notNull().default("pending"),
		cycle: integer("cycle").notNull().default(1),
		generation: integer("generation").notNull().default(1),
		attemptCount: integer("attempt_count").notNull().default(0),
		/** Start of the current delivery cycle: the retry policy's max age is measured from here (WG-029 replay). */
		cycleStartedAt: tstz("cycle_started_at").notNull().defaultNow(),
		dueAt: tstz("due_at").notNull().defaultNow(),
		leaseToken: uuid("lease_token"),
		leaseUntil: tstz("lease_until"),
		/** WG-028: send slot reserved by the destination rate limiter; consumed by the next successful claim. */
		rateAdmittedAt: tstz("rate_admitted_at"),
		deliveredAt: tstz("delivered_at"),
		lastErrorCode: text("last_error_code"),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "deliveries_grant_fk",
			columns: [t.eventId, t.appId],
			foreignColumns: [eventGrants.eventId, eventGrants.appId],
		}).onDelete("restrict"),
		foreignKey({
			name: "deliveries_subscription_app_fk",
			columns: [t.subscriptionId, t.appId],
			foreignColumns: [subscriptions.id, subscriptions.appId],
		}).onDelete("restrict"),
		foreignKey({
			name: "deliveries_version_fk",
			columns: [t.subscriptionVersionId, t.subscriptionId],
			foreignColumns: [subscriptionVersions.id, subscriptionVersions.subscriptionId],
		}).onDelete("restrict"),
		unique("deliveries_event_subscription_key").on(t.eventId, t.subscriptionId),
		check("deliveries_state_check", sql`${t.state} in ${inList(DELIVERY_STATES)}`),
		check("deliveries_body_present_check", sql`${t.body} is not null or ${t.bodyRef} is not null`),
		check("deliveries_counters_check", sql`${t.cycle} >= 1 and ${t.generation} >= 1 and ${t.attemptCount} >= 0`),
		check("deliveries_lease_check", sql`(${t.state} = 'processing') = (${t.leaseToken} is not null and ${t.leaseUntil} is not null)`),
		check("deliveries_delivered_check", sql`(${t.state} = 'delivered') = (${t.deliveredAt} is not null)`),
		index("deliveries_due_idx")
			.on(t.state, t.dueAt)
			.where(sql`${t.state} in ('pending', 'retrying')`),
		index("deliveries_active_lease_idx")
			.on(t.leaseUntil)
			.where(sql`${t.state} = 'processing'`),
		index("deliveries_app_idx").on(t.appId, t.createdAt),
	],
)

export const deliveryAttempts = pgTable(
	"delivery_attempts",
	{
		id: id(),
		deliveryId: uuid("delivery_id")
			.notNull()
			.references(() => deliveries.id, { onDelete: "restrict" }),
		cycle: integer("cycle").notNull(),
		attemptNumber: integer("attempt_number").notNull(),
		startedAt: tstz("started_at").notNull(),
		finishedAt: tstz("finished_at"),
		outcome: text("outcome"),
		httpStatus: integer("http_status"),
		elapsedMs: integer("elapsed_ms"),
		errorCode: text("error_code"),
	},
	(t) => [
		unique("delivery_attempts_number_key").on(t.deliveryId, t.cycle, t.attemptNumber),
		check("delivery_attempts_outcome_check", sql`${t.outcome} is null or ${t.outcome} in ${inList(ATTEMPT_OUTCOMES)}`),
		check("delivery_attempts_status_check", sql`${t.httpStatus} is null or ${t.httpStatus} between 100 and 599`),
		check("delivery_attempts_number_check", sql`${t.cycle} >= 1 and ${t.attemptNumber} >= 1`),
	],
)

/** Durable work records; Redis only carries {workId, dispatchVersion} for these rows. */
export const outbox = pgTable(
	"outbox",
	{
		id: id(),
		kind: text("kind").notNull(),
		entityId: uuid("entity_id").notNull(),
		generation: integer("generation").notNull().default(1),
		availableAt: tstz("available_at").notNull().defaultNow(),
		completedAt: tstz("completed_at"),
		dispatchVersion: integer("dispatch_version").notNull().default(1),
		relayToken: uuid("relay_token"),
		relayLeaseUntil: tstz("relay_lease_until"),
		nextDispatchAt: tstz("next_dispatch_at"),
		createdAt: createdAt(),
	},
	(t) => [
		unique("outbox_entity_generation_key").on(t.kind, t.entityId, t.generation),
		check("outbox_kind_check", sql`${t.kind} in ${inList(OUTBOX_KINDS)}`),
		check("outbox_versions_check", sql`${t.generation} >= 1 and ${t.dispatchVersion} >= 1`),
		index("outbox_pending_idx")
			.on(t.availableAt)
			.where(sql`${t.completedAt} is null`),
	],
)

export const replayRequests = pgTable(
	"replay_requests",
	{
		id: id(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		appId: uuid("app_id").notNull(),
		subscriptionId: uuid("subscription_id"),
		deliveryId: uuid("delivery_id").references(() => deliveries.id, { onDelete: "restrict" }),
		idempotencyKey: text("idempotency_key").notNull(),
		requestDigest: text("request_digest").notNull(),
		cycle: integer("cycle").notNull(),
		reason: text("reason").notNull(),
		requestedBy: text("requested_by").notNull(),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "replay_requests_app_scope_fk",
			columns: [t.appId, t.orgId, t.environment],
			foreignColumns: [applications.id, applications.orgId, applications.environment],
		}).onDelete("restrict"),
		foreignKey({
			name: "replay_requests_subscription_fk",
			columns: [t.subscriptionId, t.appId],
			foreignColumns: [subscriptions.id, subscriptions.appId],
		}).onDelete("restrict"),
		unique("replay_requests_idempotency_key").on(t.appId, t.idempotencyKey),
		check("replay_requests_cycle_check", sql`${t.cycle} >= 2`),
	],
)

/** WG-029: restricted re-routing of quarantined/unresolved events after correction (idempotent per org). */
export const reprocessRequests = pgTable(
	"reprocess_requests",
	{
		id: id(),
		orgId: uuid("org_id").notNull(),
		environment: text("environment").notNull(),
		eventId: uuid("event_id").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		requestDigest: text("request_digest").notNull(),
		routingWorkId: uuid("routing_work_id").notNull(),
		previousState: text("previous_state").notNull(),
		reason: text("reason").notNull(),
		requestedBy: text("requested_by").notNull(),
		createdAt: createdAt(),
	},
	(t) => [
		foreignKey({
			name: "reprocess_requests_event_scope_fk",
			columns: [t.eventId, t.orgId, t.environment],
			foreignColumns: [events.id, events.orgId, events.environment],
		}).onDelete("restrict"),
		unique("reprocess_requests_idempotency_key").on(t.orgId, t.idempotencyKey),
		check("reprocess_requests_previous_state_check", sql`${t.previousState} in ('quarantined', 'unresolved')`),
	],
)

export const auditLog = pgTable(
	"audit_log",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
		orgId: uuid("org_id").references(() => organizations.id, { onDelete: "restrict" }),
		actor: text("actor").notNull(),
		action: text("action").notNull(),
		targetType: text("target_type").notNull(),
		targetId: text("target_id"),
		safeMetadata: jsonb("safe_metadata")
			.notNull()
			.default(sql`'{}'::jsonb`),
		createdAt: createdAt(),
	},
	(t) => [index("audit_log_org_time_idx").on(t.orgId, t.createdAt)],
)

/**
 * Large encrypted payloads when the deployment has no shared disk (PAYLOAD_STORE=postgres, e.g. Vercel, where the
 * API function and the worker daemon run on different machines). Same ciphertext envelope and opaque refs as the
 * file store; rows are written before the event commits and orphaned rows are swept after a grace period.
 */
export const payloadBlobs = pgTable(
	"payload_blobs",
	{
		ref: text("ref").primaryKey(),
		ciphertext: bytea("ciphertext").notNull(),
		createdAt: createdAt(),
	},
	(t) => [check("payload_blobs_ref_check", sql`${t.ref} ~ '^[0-9a-f]{40}$'`), index("payload_blobs_created_idx").on(t.createdAt)],
)
