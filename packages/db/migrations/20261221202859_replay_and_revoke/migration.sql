CREATE TABLE "reprocess_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"event_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"routing_work_id" uuid NOT NULL,
	"previous_state" text NOT NULL,
	"reason" text NOT NULL,
	"requested_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reprocess_requests_idempotency_key" UNIQUE("org_id","idempotency_key"),
	CONSTRAINT "reprocess_requests_previous_state_check" CHECK ("previous_state" in ('quarantined', 'unresolved'))
);
--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "cycle_started_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- Existing deliveries are in their first cycle, which started when they were created.
UPDATE "deliveries" SET "cycle_started_at" = "created_at";--> statement-breakpoint
ALTER TABLE "destination_limits" ADD COLUMN "last_admitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "event_grants" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reprocess_requests" ADD CONSTRAINT "reprocess_requests_event_scope_fk" FOREIGN KEY ("event_id","org_id","environment") REFERENCES "events"("id","org_id","environment") ON DELETE RESTRICT;