import { Router } from 'express'

type Layer = {
  route?: { path: string; methods: Record<string, boolean> }
}

// Each route of a router as 'METHOD /path'.
export const routesOf = (prefix: string, router: Router) => [
  ...new Set(
    (router.stack as Layer[]).flatMap(({ route }) =>
      route
        ? Object.keys(route.methods)
            // .all() only declares who may use a route.
            .filter((method) => method !== '_all')
            .map((method) => `${method.toUpperCase()} ${prefix}${route.path}`)
        : [],
    ),
  ),
]
