/** Typed oRPC client for the dashboard procedures, with TanStack Query helpers. */
import { createORPCClient } from "@orpc/client"
import { RPCLink } from "@orpc/client/fetch"
import type { RouterClient } from "@orpc/server"
import { createTanstackQueryUtils } from "@orpc/tanstack-query"
import type { Router } from "../../api/src/rpc.ts"

// The dashboard header lets the proxy accept the one audited mutation (same-origin only).
const link = new RPCLink({ url: () => `${window.location.origin}/rpc`, headers: () => ({ "x-gateway-dashboard": "1" }) })
export const client: RouterClient<Router> = createORPCClient(link)
export const orpc = createTanstackQueryUtils(client)

/** Every view refreshes on its own so state changes show up without reloading. */
export const REFRESH_MS = 10_000
