CREATE TABLE "app_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"app_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"key_prefix" text NOT NULL CONSTRAINT "app_credentials_prefix_key" UNIQUE,
	"key_digest" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "app_credentials_status_check" CHECK ("status" in ('active', 'revoked')),
	CONSTRAINT "app_credentials_digest_check" CHECK ("key_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "app_credentials_revoked_check" CHECK (("status" = 'revoked') = ("revoked_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "provider_accounts" ADD COLUMN "api_key_ref" text;--> statement-breakpoint
ALTER TABLE "app_credentials" ADD CONSTRAINT "app_credentials_app_scope_fk" FOREIGN KEY ("app_id","org_id","environment") REFERENCES "applications"("id","org_id","environment") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "send_intents" DROP CONSTRAINT "send_intents_state_check", ADD CONSTRAINT "send_intents_state_check" CHECK ("state" in ('created', 'sending', 'bound', 'uncertain', 'failed', 'expired'));