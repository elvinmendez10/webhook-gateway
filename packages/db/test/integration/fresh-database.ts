/**
 * Creates an isolated, uniquely named database for a test run and drops it afterwards.
 * DATABASE_URL comes from the environment, or from the repo-root .env for local runs.
 */
import { SQL } from "bun"

const rootEnvUrl = async (): Promise<string | undefined> => {
	const file = Bun.file(new URL("../../../../.env", import.meta.url).pathname)
	if (!(await file.exists())) return undefined
	const line = (await file.text()).split("\n").find((l) => l.startsWith("DATABASE_URL="))
	return line?.slice("DATABASE_URL=".length).trim()
}

export const adminDatabaseUrl = async (): Promise<string> => {
	const url = process.env.DATABASE_URL ?? (await rootEnvUrl())
	if (!url) throw new Error("DATABASE_URL is not set (start infra with `bun run infra:up` and create .env)")
	return url
}

export const createFreshDatabase = async () => {
	const adminUrl = await adminDatabaseUrl()
	const name = `gateway_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`
	const admin = new SQL(adminUrl, { max: 1 })
	await admin.unsafe(`create database "${name}"`)
	const url = new URL(adminUrl)
	url.pathname = `/${name}`
	return {
		url: url.toString(),
		drop: async () => {
			await admin.unsafe(`drop database if exists "${name}" with (force)`)
			await admin.close()
		},
	}
}
