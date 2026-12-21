-- The active version must belong to this subscription. Declared here because the two tables
-- reference each other, which the Drizzle schema cannot express without losing type safety.
ALTER TABLE "subscriptions"
	ADD CONSTRAINT "subscriptions_active_version_fk"
	FOREIGN KEY ("active_version_id", "id")
	REFERENCES "subscription_versions" ("id", "subscription_id")
	ON DELETE RESTRICT;
