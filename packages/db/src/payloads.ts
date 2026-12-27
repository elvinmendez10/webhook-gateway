/**
 * WG-010 (AIR-1845): payload storage.
 *
 * Every payload is encrypted (AES-256-GCM, authenticated) before it is stored. The storage scope
 * (source id + external key) is bound as additional authenticated data, so ciphertext copied to another
 * record fails to decrypt. Envelope: [version=1][keyIdLength][keyId][iv(12)][ciphertext+tag].
 *
 * - Small payloads: inline ciphertext in PostgreSQL (events.raw_payload).
 * - Large payloads (e.g. ElevenLabs audio): files under a restricted directory with random opaque names,
 *   written temp → fsync → atomic rename → fsync directory BEFORE the DB reference is committed.
 * - Keys come from the SecretStore as "<keyId>:<base64 32 bytes>", current first; older keys stay
 *   usable for decryption during rotation.
 * - Failures surface as StorageUnavailable (never acknowledge the event) or PayloadIntegrityError
 *   (quarantine, never deliver).
 */
import { constants } from "node:fs"
import { mkdir, open, readdir, readFile, rename, rm, stat, statfs } from "node:fs/promises"
import { join, resolve, sep } from "node:path"
import type { SQL } from "bun"
import { Effect, Layer } from "effect"
import { PayloadIntegrityError, StorageUnavailable } from "@webhook-gateway/contracts"
import { PayloadStore, type StoredPayload } from "@webhook-gateway/core"

const ENVELOPE_VERSION = 1
const IV_BYTES = 12
const FILE_REF = /^[0-9a-f]{40}$/

export interface PayloadKey {
	readonly id: string
	readonly key: CryptoKey
}

/** Parses "<keyId>:<base64>" values (current first). Throws on malformed input: configuration error. */
export const importPayloadKeys = async (values: ReadonlyArray<string>): Promise<ReadonlyArray<PayloadKey>> => {
	if (values.length === 0) throw new Error("no payload encryption key configured")
	return Promise.all(
		values.map(async (value) => {
			const separator = value.indexOf(":")
			const id = value.slice(0, separator)
			const raw = Buffer.from(value.slice(separator + 1), "base64")
			if (separator <= 0 || !/^[A-Za-z0-9_-]{1,32}$/.test(id) || raw.byteLength !== 32) {
				throw new Error("payload keys must look like <keyId>:<base64 of 32 bytes>")
			}
			const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"])
			return { id, key }
		}),
	)
}

export const encryptPayload = async (bytes: Uint8Array, scope: string, current: PayloadKey): Promise<Uint8Array> => {
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
	const sealed = new Uint8Array(
		await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(scope) },
			current.key,
			bytes as Uint8Array<ArrayBuffer>,
		),
	)
	const keyId = new TextEncoder().encode(current.id)
	const out = new Uint8Array(2 + keyId.length + IV_BYTES + sealed.length)
	out[0] = ENVELOPE_VERSION
	out[1] = keyId.length
	out.set(keyId, 2)
	out.set(iv, 2 + keyId.length)
	out.set(sealed, 2 + keyId.length + IV_BYTES)
	return out
}

/** Returns undefined on any integrity problem (unknown key, tampering, wrong scope, truncation). */
export const decryptPayload = async (
	envelope: Uint8Array,
	scope: string,
	keys: ReadonlyArray<PayloadKey>,
): Promise<Uint8Array | undefined> => {
	if (envelope.length < 2 || envelope[0] !== ENVELOPE_VERSION) return undefined
	const keyIdLength = envelope[1] ?? 0
	const keyId = new TextDecoder().decode(envelope.subarray(2, 2 + keyIdLength))
	const key = keys.find((k) => k.id === keyId)
	if (!key || envelope.length < 2 + keyIdLength + IV_BYTES + 16) return undefined
	const iv = envelope.subarray(2 + keyIdLength, 2 + keyIdLength + IV_BYTES)
	try {
		return new Uint8Array(
			await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer>, additionalData: new TextEncoder().encode(scope) },
				key.key,
				envelope.subarray(2 + keyIdLength + IV_BYTES) as Uint8Array<ArrayBuffer>,
			),
		)
	} catch {
		return undefined
	}
}

/**
 * Where large ciphertext lives when there is no shared disk. `write` must be durable before it resolves (the
 * event commits right after); `read` rejects when the ref is unknown.
 */
export interface PayloadBlobBackend {
	readonly write: (ref: string, ciphertext: Uint8Array) => Promise<void>
	readonly read: (ref: string) => Promise<Uint8Array>
	readonly remove: (ref: string) => Promise<void>
}

/** Ciphertext rows in PostgreSQL (`payload_blobs`). */
export const makePostgresBlobBackend = (sql: SQL): PayloadBlobBackend => ({
	write: async (ref, ciphertext) => {
		await sql`insert into payload_blobs (ref, ciphertext) values (${ref}, ${ciphertext})`
	},
	read: async (ref) => {
		const [row] = await sql`select ciphertext from payload_blobs where ref = ${ref}`
		if (!row) throw new Error("payload blob not found")
		return new Uint8Array(row.ciphertext as Uint8Array)
	},
	remove: async (ref) => {
		await sql`delete from payload_blobs where ref = ${ref}`
	},
})

/** Deletes blobs older than the grace period that no event, conflict or delivery references (one statement). */
export const cleanupOrphanPayloadBlobs = async (sql: SQL, graceMs: number): Promise<number> => {
	const rows = await sql`delete from payload_blobs b
 where b.created_at < now() - make_interval(secs => ${graceMs / 1000})
   and not exists (select 1 from events where payload_ref = b.ref)
   and not exists (select 1 from event_conflicts where restricted_payload_ref = b.ref)
   and not exists (select 1 from deliveries where body_ref = b.ref)
 returning b.ref`
	return rows.length
}

export interface PayloadStoreOptions {
	readonly keys: ReadonlyArray<PayloadKey>
	/** Directory for the file store. Ignored when `backend` is set. */
	readonly directory: string
	/** Stores large payloads somewhere other than the local disk (e.g. PostgreSQL on Vercel). */
	readonly backend?: PayloadBlobBackend
	/** Payloads up to this size are stored inline in PostgreSQL. */
	readonly inlineMaxBytes?: number
	/** Refuse new files when free space would drop below this. */
	readonly minFreeBytes?: number
	readonly maxFiles?: number
	/** Test seam: replaces the low-level file write. */
	readonly writeFile?: (path: string, bytes: Uint8Array) => Promise<void>
}

const pathFor = (directory: string, ref: string) => join(directory, ref.slice(0, 2), ref.slice(2, 4), `${ref}.bin`)

/** Durable write: temp file + fsync + atomic rename + fsync of the target directory. */
const durableWrite = async (directory: string, target: string, bytes: Uint8Array) => {
	const tmpDir = join(directory, "tmp")
	await mkdir(tmpDir, { recursive: true, mode: 0o700 })
	const tmp = join(tmpDir, `${crypto.randomUUID()}.part`)
	const handle = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
	try {
		await handle.writeFile(bytes)
		await handle.sync()
	} finally {
		await handle.close()
	}
	const targetDir = resolve(target, "..")
	await mkdir(targetDir, { recursive: true, mode: 0o700 })
	await rename(tmp, target)
	const dir = await open(targetDir, constants.O_RDONLY)
	try {
		await dir.sync()
	} finally {
		await dir.close()
	}
}

/* Directory walks are deliberately sequential: bounded file-system I/O, and cleanup rechecks the
   database for each file right before deleting it. */
/* oxlint-disable no-await-in-loop */
const countFiles = async (directory: string): Promise<number> => {
	let total = 0
	for (const a of await readdir(directory).catch(() => [])) {
		if (a === "tmp" || a.length !== 2) continue
		for (const b of await readdir(join(directory, a)).catch(() => []))
			total += (await readdir(join(directory, a, b)).catch(() => [])).length
	}
	return total
}

/* oxlint-enable no-await-in-loop */

export const makePayloadStore = (options: PayloadStoreOptions): PayloadStore["Service"] => {
	const [current] = options.keys
	if (!current) throw new Error("no payload encryption key configured")
	const inlineMax = options.inlineMaxBytes ?? 256 * 1024
	const directory = resolve(options.directory)
	const write = options.writeFile ?? ((path: string, bytes: Uint8Array) => durableWrite(directory, path, bytes))

	return {
		put: (bytes, context) =>
			Effect.tryPromise({
				try: async (): Promise<StoredPayload> => {
					const ciphertext = await encryptPayload(bytes, context.scope, current)
					if (!context.forceFile && bytes.byteLength <= inlineMax) return { _tag: "Inline", ciphertext }
					if (options.backend) {
						const ref = Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString("hex")
						await options.backend.write(ref, ciphertext)
						return { _tag: "File", ref }
					}
					await mkdir(directory, { recursive: true, mode: 0o700 })
					const fs = await statfs(directory)
					if (fs.bavail * fs.bsize - ciphertext.byteLength < (options.minFreeBytes ?? 512 * 1024 * 1024)) throw new Error("disk budget")
					if (options.maxFiles !== undefined && (await countFiles(directory)) >= options.maxFiles) throw new Error("file budget")
					const ref = Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString("hex")
					await write(pathFor(directory, ref), ciphertext)
					return { _tag: "File", ref }
				},
				catch: () => new StorageUnavailable({ operation: "payload_put" }),
			}),
		discardUncommitted: (ref) =>
			Effect.promise(async () => {
				if (!FILE_REF.test(ref)) return
				if (options.backend) await options.backend.remove(ref).catch(() => undefined)
				else await rm(pathFor(directory, ref), { force: true }).catch(() => undefined)
			}),
		get: (stored, context) =>
			Effect.gen(function* () {
				let envelope: Uint8Array
				const ref = stored._tag === "File" ? stored.ref : "inline"
				if (stored._tag === "Inline") envelope = stored.ciphertext
				else {
					if (!FILE_REF.test(stored.ref)) return yield* new PayloadIntegrityError({ ref })
					const backend = options.backend
					const path = pathFor(directory, stored.ref)
					if (!backend && !path.startsWith(directory + sep)) return yield* new PayloadIntegrityError({ ref })
					const blobRef = stored.ref
					envelope = yield* Effect.tryPromise({
						try: async () => (backend ? await backend.read(blobRef) : new Uint8Array(await readFile(path))),
						catch: () => new StorageUnavailable({ operation: "payload_get" }),
					})
				}
				const plain = yield* Effect.promise(() => decryptPayload(envelope, context.scope, options.keys))
				return plain ?? (yield* new PayloadIntegrityError({ ref }))
			}),
	}
}

export const payloadStoreLayer = (options: PayloadStoreOptions) => Layer.succeed(PayloadStore, makePayloadStore(options))

/* oxlint-disable no-await-in-loop */
/**
 * Orphan cleanup: deletes payload files that are older than `graceMs` AND not referenced by any event,
 * conflict or delivery. `isReferenced` must query the database at deletion time (recheck).
 */
export const cleanupOrphanPayloads = async (options: {
	readonly directory: string
	readonly graceMs: number
	readonly now: Date
	readonly isReferenced: (ref: string) => Promise<boolean>
}): Promise<{ readonly deleted: number; readonly kept: number }> => {
	const directory = resolve(options.directory)
	let deleted = 0
	let kept = 0
	for (const a of await readdir(directory).catch(() => [])) {
		if (!/^[a-f0-9]{2}$/.test(a)) continue
		for (const b of await readdir(join(directory, a)).catch(() => [])) {
			for (const file of await readdir(join(directory, a, b)).catch(() => [])) {
				const ref = file.replace(/\.bin$/, "")
				const path = join(directory, a, b, file)
				if (!FILE_REF.test(ref) || path !== pathFor(directory, ref)) continue
				const info = await stat(path).catch(() => undefined)
				const old = info !== undefined && options.now.getTime() - info.mtimeMs > options.graceMs
				if (old && !(await options.isReferenced(ref))) {
					await rm(path, { force: true })
					deleted++
				} else kept++
			}
		}
	}
	return { deleted, kept }
}
/* oxlint-enable no-await-in-loop */
