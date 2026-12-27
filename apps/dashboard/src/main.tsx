import "@fontsource/inter/latin-400.css"
import "@fontsource/inter/latin-500.css"
import "@fontsource/inter/latin-600.css"
import "@fontsource/geist-sans/latin-500.css"
import "@fontsource/geist-sans/latin-600.css"
import "@fontsource/geist-mono/latin-400.css"
import "@fontsource/geist-mono/latin-600.css"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { ConnectProject } from "./connect.tsx"
import { Audit } from "./pages/audit.tsx"
import { Deliveries } from "./pages/deliveries.tsx"
import { Events } from "./pages/events.tsx"
import { Overview, WINDOWS, type WindowKey } from "./pages/overview.tsx"
import { Projects } from "./pages/projects.tsx"
import { Sources } from "./pages/sources.tsx"
import { Shell } from "./shell.tsx"

/** Search params are untrusted: keep short strings and small positive page numbers only. */
const text = (value: unknown) => (typeof value === "string" && value.length > 0 && value.length < 100 ? value : undefined)
const page = (value: unknown) => {
	const n = Number(value)
	return Number.isInteger(n) && n > 1 && n < 10_000 ? n : undefined
}

const rootRoute = createRootRoute({ component: Shell })
const routeTree = rootRoute.addChildren([
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/",
		component: Overview,
		validateSearch: (s: Record<string, unknown>): { window?: WindowKey | undefined } => ({
			window: typeof s.window === "string" && s.window in WINDOWS ? (s.window as WindowKey) : undefined,
		}),
	}),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/projects",
		component: Projects,
		validateSearch: (s: Record<string, unknown>): { org?: string | undefined; q?: string | undefined } => ({
			org: text(s.org),
			q: text(s.q),
		}),
	}),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/sources",
		component: Sources,
		validateSearch: (s: Record<string, unknown>): { provider?: string | undefined; q?: string | undefined } => ({
			provider: text(s.provider),
			q: text(s.q),
		}),
	}),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/events",
		component: Events,
		validateSearch: (
			s: Record<string, unknown>,
		): { state?: string | undefined; provider?: string | undefined; q?: string | undefined; page?: number | undefined } => ({
			state: text(s.state),
			provider: text(s.provider),
			q: text(s.q),
			page: page(s.page),
		}),
	}),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/deliveries",
		component: Deliveries,
		validateSearch: (
			s: Record<string, unknown>,
		): { state?: string | undefined; app?: string | undefined; q?: string | undefined; page?: number | undefined } => ({
			state: text(s.state),
			app: text(s.app),
			q: text(s.q),
			page: page(s.page),
		}),
	}),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/audit",
		component: Audit,
		validateSearch: (s: Record<string, unknown>): { q?: string | undefined; action?: string | undefined; actor?: string | undefined } => ({
			q: text(s.q),
			action: text(s.action),
			actor: text(s.actor),
		}),
	}),
	createRoute({ getParentRoute: () => rootRoute, path: "/connect", component: ConnectProject }),
])
const router = createRouter({ routeTree })
declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router
	}
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 5_000 } } })
createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>
	</StrictMode>,
)
