import { defineConfig } from "drizzle-kit"

/** Only used by `drizzle-kit generate` (offline). Migrations are applied by `bun run migrate` (locked), never by drizzle-kit push. */
export default defineConfig({
	dialect: "postgresql",
	schema: "./src/schema.ts",
	out: "./migrations",
})
