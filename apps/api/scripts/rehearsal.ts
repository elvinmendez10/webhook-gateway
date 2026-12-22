/** Disposable Docker project only. Never read deployment credentials or use a caller-supplied target. */
import { strict as assert } from "node:assert"
import { randomBytes, createHmac } from "node:crypto"
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { emailEvent, signResend, testSecret } from "@webhook-gateway/testing"

const nonce = randomBytes(8).toString("hex")
const project = "wg-check-" + nonce
const dir = await mkdtemp(join(tmpdir(), "wg-rehearsal-"))
const secret = testSecret()
const eleven = randomBytes(32).toString("hex")
const password = randomBytes(24).toString("hex")
const env = {
	...process.env,
	GATEWAY_IMAGE: "webhook-gateway:check-" + nonce,
	GATEWAY_API_ENV: join(dir, "api.env"),
	GATEWAY_MIGRATE_ENV: join(dir, "migrate.env"),
	GATEWAY_WORKER_ENV: join(dir, "worker.env"),
	GATEWAY_HTTP_PORT: "0",
	REHEARSAL_PASSWORD: password,
	REHEARSAL_DIR: dir,
	RECEIVER_KEY: testSecret(),
	SECOND_KEY: testSecret(),
	AUDIO_KEY: testSecret(),
}
const command = async (cmd: string[]) => {
	const child = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" })
	const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	if (code !== 0) throw new Error(cmd[0] + " failed: " + err.slice(-1200))
	return out.trim()
}
let restored = false
const compose = (...args: string[]) =>
	command([
		"docker",
		"compose",
		"--env-file",
		"/dev/null",
		"-p",
		project,
		"-f",
		"infra/compose.runtime.yaml",
		"-f",
		"infra/compose.rehearsal.yaml",
		...(restored ? ["-f", "infra/compose.restored.yaml"] : []),
		...args,
	])
const query = (sql: string) =>
	compose("exec", "-T", "db", "psql", "-U", "gateway", "-d", "rehearsal", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql)
const until = async (label: string, ok: () => Promise<boolean>, timeout = 60_000) => {
	const start = performance.now()
	while (performance.now() - start < timeout) {
		if (await ok()) return Math.round(performance.now() - start)
		await Bun.sleep(300)
	}
	throw Error("timeout: " + label)
}
const save = (file: string, lines: string[]) => writeFile(file, lines.join("\n"), { mode: 0o600 })
try {
	const baseEnv = [
		"NODE_ENV=test",
		"PUBLIC_BASE_URL=https://gateway.example.test",
		"QUEUE_PREFIX=rehearsal-test",
		"DATABASE_URL=postgresql://gateway:" + password + "@db:5432/rehearsal",
	]
	const roleEnv = (role: string) => baseEnv.map((line) => line.replace("postgresql://gateway:", "postgresql://" + role + ":"))
	const shared = [
		"REDIS_URL=redis://queue:6379",
		"OUTBOX_POLL_MS=100",
		"SECRET_GATEWAY_CORRELATION_KEY=" + randomBytes(32).toString("base64"),
		"SECRET_PAYLOADS_ENCRYPTION_KEYS=k1:" + randomBytes(32).toString("base64"),
	]

	await save(env.GATEWAY_MIGRATE_ENV, baseEnv)
	await save(env.GATEWAY_API_ENV, [
		...roleEnv("gateway_api"),
		...shared,
		"SECRET_MANAGEMENT_API_TOKEN=" + randomBytes(32).toString("hex"),
		"SECRET_RESEND=" + secret,
		"SECRET_ELEVENLABS=" + eleven,
	])
	await save(env.GATEWAY_WORKER_ENV, [
		...roleEnv("gateway_worker"),
		...shared,
		"SECRET_SUBSCRIPTIONS_DEVELOPMENT_PILOT_EMAIL_MAIN=" + env.RECEIVER_KEY,
		"SECRET_SUBSCRIPTIONS_DEVELOPMENT_SECOND_EMAIL_MAIN=" + env.SECOND_KEY,
		"SECRET_SUBSCRIPTIONS_DEVELOPMENT_PILOT_AUDIO=" + env.AUDIO_KEY,
	])
	await command([
		"openssl",
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-days",
		"1",
		"-subj",
		"/CN=receiver",
		"-addext",
		"subjectAltName=DNS:receiver",
		"-keyout",
		join(dir, "receiver.key"),
		"-out",
		join(dir, "receiver.pem"),
	])
	// The private temporary directory stays 0700. The unprivileged fixture container reads its bind mount.
	await chmod(join(dir, "receiver.key"), 0o644)
	await command(["docker", "build", "-t", env.GATEWAY_IMAGE, "."])
	await assert.rejects(
		() =>
			command([
				"docker",
				"run",
				"--rm",
				"--env-file",
				env.GATEWAY_API_ENV,
				"-e",
				"NODE_ENV=production",
				env.GATEWAY_IMAGE,
				"apps/api/src/main.ts",
			]),
		/QUEUE_PREFIX/,
	)
	await compose("up", "-d", "--wait", "--wait-timeout", "60", "db", "queue", "receiver", "operator")
	await compose("run", "--rm", "--no-deps", "migrate")
	// These short-lived test logins have the runtime grants only. The operator owns schema setup.
	await query("CREATE ROLE gateway_api LOGIN PASSWORD '" + password + "'; CREATE ROLE gateway_worker LOGIN PASSWORD '" + password + "'")
	await query(await Bun.file("infra/runtime-grants.sql").text())
	assert.equal(
		await query(
			"select has_table_privilege('gateway_api','deliveries','UPDATE') or has_table_privilege('gateway_worker','app_credentials','SELECT')",
		),
		"f",
	)
	await compose("up", "-d", "--wait", "--no-deps", "--wait-timeout", "60", "api")
	const origin = async () => {
		const address = await compose("port", "api", "3000")
		assert.match(address, /^127\.0\.0\.1:\d+$/)
		return "http://" + address
	}
	let base = await origin()
	const health = () => fetch(base + "/health/ready", { signal: AbortSignal.timeout(5000) })
	const ids = JSON.parse(await compose("exec", "-T", "operator", "bun", "packages/db/test/rehearsal/seed.ts"))
	const subscribe = async (provider: "resend" | "elevenlabs", app = "pilot") => {
		const email = provider === "resend"
		const name = email ? "email" : "audio"
		return JSON.parse(
			await compose(
				"exec",
				"-T",
				"operator",
				"bun",
				"packages/db/scripts/subscribe.ts",
				"--source",
				ids[provider],
				"--org",
				"Rehearsal",
				"--app",
				app,
				"--actor",
				"rehearsal",
				"--env",
				"development",
				"--url",
				"https://receiver:4443/" + (app === "second" ? "second" : name),
				"--approved-host",
				"receiver",
				"--secret-ref",
				"subscriptions/development/" + app + "/" + (app === "pilot-email" ? "main" : email ? "email-main" : name),
				"--types",
				email ? "com.resend.email.delivered" : "com.elevenlabs.post_call_audio",
				...(email ? [] : ["--agent", "agent_test"]),
			),
		)
	}
	const subscription = await subscribe("resend")
	const audioSubscription = await subscribe("elevenlabs")
	await assert.rejects(() => subscribe("resend"))
	await assert.rejects(() => subscribe("resend", "pilot-email"))
	await assert.rejects(() => subscribe("elevenlabs", "other-owner"))
	assert.equal(await query("select count(*) from applications where slug='other-owner'"), "0")
	assert.equal(await query("select count(*) from sources"), "2")
	const path = "/hooks/resend/" + ids.resend
	const body = emailEvent("email.delivered")
	const send = async (id: string, payload = body, signedBody = payload) => {
		const res = await fetch(base + path, {
			method: "POST",
			headers: signResend({ body: signedBody, id, secret, timestamp: new Date() }),
			body: payload,
			signal: AbortSignal.timeout(10000),
		})
		return [res.status, ((await res.json()) as { status?: string }).status] as const
	}
	assert.equal((await fetch(base + "/rpc/system/status", { method: "POST" })).status, 404)
	assert.equal((await send("msg_bad", body + " ", body))[0], 401)
	await compose("stop", "queue")
	const degraded = await health()
	assert.equal(degraded.status, 200)
	assert.equal(((await degraded.json()) as { degraded: { redis: string } }).degraded.redis, "down")
	assert.deepEqual(await send("msg_offline"), [200, "accepted"])
	await compose("start", "queue")
	await compose("stop", "db")
	assert.equal((await health()).status, 503)
	assert.equal((await send("msg_database"))[0], 503)
	await compose("start", "db")
	await until("readiness after PostgreSQL restart", async () => (await health()).ok)
	assert.deepEqual(await send("msg_database"), [200, "accepted"])
	const duplicates = await Promise.all(Array.from({ length: 24 }, () => send("msg_race")))
	assert.equal(duplicates.filter((r) => r[1] === "accepted").length, 1)
	assert.equal(duplicates.filter((r) => r[1] === "duplicate").length, 23)
	const timestamp = Math.floor(Date.now() / 1000)
	const postAudio = async (conversation = "conv_test") => {
		const audio = JSON.stringify({
			type: "post_call_audio",
			event_timestamp: timestamp,
			data: { agent_id: "agent_test", conversation_id: conversation, full_audio: "YWJj".repeat(1048576) },
		})
		const sig = createHmac("sha256", eleven)
			.update(timestamp + "." + audio)
			.digest("hex")
		const response = await fetch(base + "/hooks/elevenlabs/" + ids.elevenlabs, {
			method: "POST",
			headers: { "elevenlabs-signature": "t=" + timestamp + ",v0=" + sig },
			body: audio,
			signal: AbortSignal.timeout(15000),
		})
		assert.equal(response.status, 200)
		return ((await response.json()) as { status: string }).status
	}
	const audioStart = performance.now()
	assert.equal(await postAudio(), "accepted")
	console.log({ audioAckMs: Math.round(performance.now() - audioStart) })
	assert.equal(await postAudio(), "duplicate")
	const timings: number[] = []
	const start = performance.now()
	const clients = 16,
		perClient = 100
	await Promise.all(
		Array.from({ length: clients }, async (_, i) => {
			for (let j = 0; j < perClient; j++) {
				const t = performance.now()
				assert.deepEqual(await send("msg_load_" + i + "_" + j), [200, "accepted"])
				timings.push(performance.now() - t)
			}
		}),
	)
	const seconds = (performance.now() - start) / 1000
	timings.sort((a, b) => a - b)
	const percentile = (p: number) => Number(timings[Math.ceil(p * timings.length) - 1]!.toFixed(2))
	const expected = clients * perClient + 4
	assert.equal(await query("select count(*) from events"), String(expected))
	assert.equal(await query("select count(*) from outbox where completed_at is null"), String(expected))
	console.log({
		requests: timings.length,
		clients,
		rps: Math.round(timings.length / seconds),
		p50: percentile(0.5),
		p95: percentile(0.95),
		p99: percentile(0.99),
		pending: expected,
	})
	await compose("restart", "api")
	base = await origin()
	await until("API restart", async () => (await health().catch(() => null))?.ok === true)
	assert.deepEqual(await send("msg_offline"), [200, "duplicate"])
	// Quiesce the sole writer before taking the paired snapshot. The worker has never started.
	await compose("stop", "api")
	assert.ok(Number(await query("select count(*) from events where payload_ref is not null")) > 0)
	const db = (...args: string[]) => compose("exec", "-T", "db", ...args)
	await db("pg_dump", "-U", "gateway", "-Fc", "-f", "/tmp/rehearsal.dump", "rehearsal")
	await compose("run", "--rm", "--no-deps", "restore")
	// Keep the original offline and restore under the runtime name with the same restricted roles.
	await db("psql", "-U", "gateway", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "ALTER DATABASE rehearsal RENAME TO original_snapshot")
	await db("createdb", "-U", "gateway", "-T", "template0", "rehearsal")
	await db("pg_restore", "-U", "gateway", "--exit-on-error", "-d", "rehearsal", "/tmp/rehearsal.dump")
	restored = true
	assert.equal(await query("select count(*) from outbox where completed_at is null"), String(expected))
	await compose("up", "-d", "--wait", "--no-deps", "--force-recreate", "--wait-timeout", "60", "api")
	base = await origin()
	assert.deepEqual(await send("msg_offline"), [200, "duplicate"])
	console.log({ restoredPending: expected, duplicateAfterRestore: true })
	await compose("up", "-d", "--no-deps", "worker")
	const drainMs = await until(
		"outbox drain",
		async () => (await query("select count(*) from outbox where completed_at is null")) === "0",
		120000,
	)
	assert.equal(await query("select count(*) from deliveries where state='delivered'"), String(expected))
	assert.equal(await query("select count(*) from deliveries d join applications a on a.id=d.app_id where a.slug='observer'"), "0")
	assert.equal(await query("select count(*) from deliveries where body_ref is not null and body is null"), "1")
	const receipts = (await compose("logs", "--no-log-prefix", "receiver")).split("\n")
	assert.equal(receipts.filter((line) => line.includes('"received"')).length, expected)
	const audioId = await query("select id from deliveries where body_ref is not null")
	assert.equal(receipts.filter((line) => line.includes(JSON.stringify({ matchedRetry: audioId }))).length, 1)
	assert.equal(
		await query(`select string_agg(a.http_status::text || ':' || a.outcome, ',' order by a.attempt_number)
			from delivery_attempts a join deliveries d on d.id = a.delivery_id where d.body_ref is not null`),
		"503:retryable,204:delivered",
	)
	await until("worker health", async () => (await compose("ps", "--format", "{{.Health}}", "worker")) === "healthy")
	console.log({ drainMs, delivered: expected, observer: 0, remainingWork: 0 })
	// Rehearse a single subscription rollback without disabling either upstream source.
	await subscribe("resend", "second")
	assert.equal(await query("select count(*) from sources"), "2")
	const secondBody = emailEvent("email.delivered", ids.secondEmail)
	const secondCanary = async (id: string) => {
		assert.deepEqual(await send(id, secondBody), [200, "accepted"])
		assert.deepEqual(await send(id, secondBody), [200, "duplicate"])
		await until(
			"second app delivery",
			async () =>
				(await query(
					`select a.slug || ':' || d.state from deliveries d join events e on e.id=d.event_id join applications a on a.id=d.app_id where e.external_key='${id}'`,
				)) === "second:delivered",
		)
	}
	await secondCanary("msg_second_active")
	const pilot = subscription.subscriptionId
	const change = async (action: string, source = ids.resend, subscriptionId = pilot) =>
		JSON.parse(
			await compose(
				"exec",
				"-T",
				"operator",
				"bun",
				"packages/db/scripts/cutover.ts",
				"--subscription",
				subscriptionId,
				"--app",
				"pilot",
				"--env",
				"development",
				"--source",
				source,
				"--action",
				action,
				"--actor",
				"rehearsal",
			),
		)
	assert.equal((await change("status")).enabled, true)
	await assert.rejects(() => change("pause", ids.elevenlabs))
	assert.equal((await change("pause")).changed, true)
	assert.equal((await change("pause")).changed, false)
	await secondCanary("msg_second_during_pause")
	assert.deepEqual(await send("msg_paused"), [200, "accepted"])
	await until("paused pilot", async () => (await query("select routing_state from events where external_key='msg_paused'")) === "ignored")
	assert.equal(await query("select count(*) from deliveries d join events e on e.id=d.event_id where e.external_key='msg_paused'"), "0")
	await query("update applications set status='suspended' where slug='pilot'")
	await assert.rejects(() => change("resume"))
	await query("update applications set status='active' where slug='pilot'")
	assert.equal((await change("resume")).changed, true)
	assert.deepEqual(await send("msg_resumed"), [200, "accepted"])
	await until(
		"resumed pilot",
		async () =>
			(await query("select d.state from deliveries d join events e on e.id=d.event_id where e.external_key='msg_resumed'")) === "delivered",
	)
	assert.equal(await query("select count(*) from audit_log where action in ('subscription.pause','subscription.resume')"), "2")
	assert.equal(await query("select count(*) from deliveries where state='delivered'"), String(expected + 3))
	const audioChange = (action: string) => change(action, ids.elevenlabs, audioSubscription.subscriptionId)
	assert.equal((await audioChange("pause")).changed, true)
	assert.equal(await postAudio("conv_paused"), "accepted")
	await until(
		"paused audio",
		async () => (await query("select routing_state from events where external_key='post_call_audio:conv_paused'")) === "ignored",
	)
	assert.equal((await audioChange("resume")).changed, true)
	assert.equal(await postAudio("conv_resumed"), "accepted")
	await until(
		"resumed audio",
		async () =>
			(await query(
				"select d.state from deliveries d join events e on e.id=d.event_id where e.external_key='post_call_audio:conv_resumed'",
			)) === "delivered",
	)
	assert.equal(await query("select count(*) from audit_log where action in ('subscription.pause','subscription.resume')"), "4")
	assert.equal(await query("select count(*) from deliveries"), String(expected + 4))
	assert.equal(await query("select count(*) from deliveries d join applications a on a.id=d.app_id where a.slug='second'"), "2")
	assert.equal(await query("select count(*) from deliveries d join applications a on a.id=d.app_id where a.slug='observer'"), "0")
	console.log("PASS  One Resend source served two separately signed destinations. Pausing the pilot left the second app active.")
	console.log({ providersRehearsed: 2, scopeMismatchRejected: true, pausedFanout: 0, resumedFanout: 2, auditedChanges: 4 })
	// Pace a second workload with the worker online. Keep the initial ingestion-only burst separate.
	const redisCommands = async () => {
		const info = await compose("exec", "-T", "queue", "redis-cli", "info", "stats")
		const count = Number(info.match(/total_commands_processed:(\d+)/)?.[1])
		assert.ok(Number.isFinite(count))
		return count
	}
	const dbSize = async () => Number(await query("select pg_database_size(current_database())"))
	const beforeSize = await dbSize()
	const beforeCommands = await redisCommands()
	const count = 180
	const large = JSON.stringify({ ...JSON.parse(body), padding: "x".repeat(32768) })
	const started = performance.now()
	const pool = query("select count(*) from pg_stat_activity where usename in ('gateway_api','gateway_worker')")
	const latency = await Promise.all(
		Array.from({ length: count }, async (_, i) => {
			await Bun.sleep((i * 1000) / 30)
			const sent = performance.now()
			assert.deepEqual(await send("msg_paced_" + i, i % 10 === 0 ? secondBody : i % 3 === 0 ? large : body), [200, "accepted"])
			return performance.now() - sent
		}),
	)
	const secondsPaced = (performance.now() - started) / 1000
	const filter = "from deliveries d join events e on e.id=d.event_id where e.external_key ~ '^msg_paced_[0-9]+$'"
	await until("paced workload", async () => Number(await query("select count(*) " + filter + " and d.state='delivered'")) === count)
	assert.equal(Number(await query("select count(*) " + filter)), count)
	assert.equal(Number(await query("select count(*) " + filter + " and d.app_id=(select id from applications where slug='second')")), 18)
	assert.equal(Number(await query("select count(*) " + filter + " and d.app_id=(select id from applications where slug='pilot')")), 162)
	const dispatch = Number(
		await query(`select percentile_cont(0.95) within group (order by extract(epoch from (a.started_at-e.received_at))*1000)
		from delivery_attempts a join deliveries d on d.id=a.delivery_id join events e on e.id=d.event_id where a.attempt_number=1 and e.external_key ~ '^msg_paced_[0-9]+$'`),
	)
	const ack = latency.toSorted((a, b) => a - b)[Math.ceil(count * 0.95) - 1]!
	const memory = async (service: string) =>
		Number((await compose("exec", "-T", service, "cat", "/proc/1/status")).match(/VmHWM:\s+(\d+)/)?.[1])
	console.log({
		pacedRequests: count,
		pacedRps: count / secondsPaced,
		ackP95Ms: ack,
		dispatchP95Ms: dispatch,
		redisCommands: (await redisCommands()) - beforeCommands,
		dbGrowthBytes: (await dbSize()) - beforeSize,
		dbConnections: Number(await pool),
		apiPeakKiB: await memory("api"),
		workerPeakKiB: await memory("worker"),
	})
	assert.ok(ack < 250 && dispatch < 5000, "Paced workload missed latency targets")
} catch (error) {
	for (const service of ["api", "worker", "receiver"]) {
		const log = await compose("logs", "--tail", "5", service).catch(() => "")
		console.error(
			log
				.replaceAll(password, "[redacted]")
				.replaceAll(secret, "[redacted]")
				.replaceAll(eleven, "[redacted]")
				.replaceAll(env.RECEIVER_KEY, "[redacted]")
				.replaceAll(env.SECOND_KEY, "[redacted]")
				.replaceAll(env.AUDIO_KEY, "[redacted]"),
		)
	}
	throw error
} finally {
	try {
		await compose("down", "--volumes", "--timeout", "10")
	} finally {
		await command(["docker", "image", "rm", env.GATEWAY_IMAGE]).catch(() => "")
		await rm(dir, { recursive: true, force: true })
	}
}
