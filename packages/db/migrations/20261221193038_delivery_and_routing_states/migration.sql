DROP INDEX "deliveries_due_idx";--> statement-breakpoint
CREATE INDEX "deliveries_due_idx" ON "deliveries" ("state","due_at") WHERE "state" in ('pending', 'retrying');--> statement-breakpoint
DROP INDEX "deliveries_active_lease_idx";--> statement-breakpoint
CREATE INDEX "deliveries_active_lease_idx" ON "deliveries" ("lease_until") WHERE "state" = 'processing';--> statement-breakpoint
ALTER TABLE "deliveries" DROP CONSTRAINT "deliveries_state_check", ADD CONSTRAINT "deliveries_state_check" CHECK ("state" in ('pending', 'processing', 'retrying', 'delivered', 'dead_letter', 'cancelled'));--> statement-breakpoint
ALTER TABLE "deliveries" DROP CONSTRAINT "deliveries_lease_check", ADD CONSTRAINT "deliveries_lease_check" CHECK (("state" = 'processing') = ("lease_token" is not null and "lease_until" is not null));--> statement-breakpoint
ALTER TABLE "events" DROP CONSTRAINT "events_routing_state_check", ADD CONSTRAINT "events_routing_state_check" CHECK ("routing_state" in ('pending', 'routed', 'ignored', 'unresolved', 'quarantined'));--> statement-breakpoint
ALTER TABLE "events" DROP CONSTRAINT "events_quarantine_reason_check", ADD CONSTRAINT "events_quarantine_reason_check" CHECK ("routing_state" not in ('quarantined', 'unresolved') or "quarantine_reason" is not null);