/**
 * Creates a throwaway self-signed certificate for 127.0.0.1/localhost before the integration suite runs, so the
 * Redis TLS disconnect test can use real certificate verification (`rediss://`, as with Upstash). The test
 * process trusts it through NODE_EXTRA_CA_CERTS, which Bun reads at startup. Nothing here is committed.
 */
import { mkdirSync } from "node:fs"
import { join } from "node:path"

const dir = join(import.meta.dir, "..", ".tls")
mkdirSync(dir, { recursive: true })
const result = Bun.spawnSync(
	[
		"openssl",
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-days",
		"1",
		"-subj",
		"/CN=localhost",
		"-addext",
		"subjectAltName=DNS:localhost,IP:127.0.0.1",
		"-keyout",
		join(dir, "key.pem"),
		"-out",
		join(dir, "cert.pem"),
	],
	{ stdout: "ignore", stderr: "pipe" },
)
if (result.exitCode !== 0) {
	console.error("could not create the test TLS certificate:", result.stderr.toString())
	process.exit(1)
}
