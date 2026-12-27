CREATE TABLE "payload_blobs" (
	"ref" text PRIMARY KEY,
	"ciphertext" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payload_blobs_ref_check" CHECK ("ref" ~ '^[0-9a-f]{40}$')
);
--> statement-breakpoint
CREATE INDEX "payload_blobs_created_idx" ON "payload_blobs" ("created_at");