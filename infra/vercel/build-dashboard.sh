#!/usr/bin/env bash
# Builds the hosted dashboard as a standalone Vercel project directory (nothing to install on Vercel):
#   public/     the React app (static, served by Vercel's CDN)
#   server.js   apps/dashboard/src/vercel.ts bundled with its dependencies (Bun preset entry)
#   vercel.json Bun runtime, region iad1; bun.lock and .vercelignore
# Usage: infra/vercel/build-dashboard.sh <out-dir>   (then `vercel deploy --prod` from <out-dir>)
set -euo pipefail
cd "$(dirname "$0")/../.."
out="${1:?usage: build-dashboard.sh <out-dir>}"
rm -rf "$out/public" "$out/server.js"
mkdir -p "$out/public"

bun build apps/dashboard/src/index.html --outdir "$out/public" --minify > /dev/null
html_json="$(bun -e 'process.stdout.write(JSON.stringify(await Bun.file(process.argv[1]).text()))' "$out/public/index.html")"
bun build apps/dashboard/src/vercel.ts --target=bun --minify --outfile "$out/server.js" --define "DASHBOARD_INDEX_HTML=$html_json" > /dev/null

cat > "$out/package.json" <<'JSON'
{ "name": "webhook-gateway-dashboard", "private": true, "type": "module" }
JSON
# Bun preset: public/ is served by the CDN first, every other path reaches server.js with its original URL.
cat > "$out/vercel.json" <<'JSON'
{
	"$schema": "https://openapi.vercel.sh/vercel.json",
	"framework": "bun",
	"bunVersion": "1.4.x",
	"regions": ["iad1"]
}
JSON
# The preset needs a bun.lock; with no dependencies Bun does not write one, so write the empty text lockfile.
cat > "$out/bun.lock" <<'LOCK'
{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "webhook-gateway-dashboard",
    },
  },
  "packages": {},
}
LOCK
printf '.env*\n.vercel\nnode_modules\n' > "$out/.vercelignore"
echo "dashboard built in $out ($(du -sh "$out/public" | cut -f1) static, $(du -h "$out/server.js" | cut -f1) server)"
