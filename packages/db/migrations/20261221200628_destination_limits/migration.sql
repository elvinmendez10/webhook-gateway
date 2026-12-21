CREATE TABLE "destination_limits" (
	"destination_id" uuid PRIMARY KEY,
	"max_concurrency" integer DEFAULT 3 NOT NULL,
	"rate_per_second" integer DEFAULT 5 NOT NULL,
	"next_slot_at" timestamp with time zone DEFAULT now() NOT NULL,
	"breaker_state" text DEFAULT 'closed' NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"failure_threshold" integer DEFAULT 5 NOT NULL,
	"cool_down_ms" integer DEFAULT 60000 NOT NULL,
	"open_until" timestamp with time zone,
	CONSTRAINT "destination_limits_state_check" CHECK ("breaker_state" in ('closed', 'open', 'half_open')),
	CONSTRAINT "destination_limits_values_check" CHECK ("max_concurrency" >= 1 and "rate_per_second" >= 1 and "failure_threshold" >= 1 and "cool_down_ms" >= 1000),
	CONSTRAINT "destination_limits_open_check" CHECK (("breaker_state" = 'open') = ("open_until" is not null))
);
--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "rate_admitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "destination_limits" ADD CONSTRAINT "destination_limits_destination_id_destinations_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "destinations"("id") ON DELETE RESTRICT;