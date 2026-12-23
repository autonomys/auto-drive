import { RequestHandler, Router } from 'express'
import { createLogger } from '../drivers/logger.js'

const logger = createLogger('http:router')

const METHODS = ['all', 'get', 'post', 'put', 'patch', 'delete'] as const

const asyncSafeHandler =
  (handler: RequestHandler): RequestHandler =>
  async (req, res, next) => {
    try {
      await handler(req, res, next)
    } catch (error) {
      logger.error(
        '%s %s%s failed',
        req.method,
        req.baseUrl,
        req.route?.path,
        error,
      )
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' })
      }
    }
  }

// A route also takes arrays of handlers. Error handlers, which Express tells
// apart by their four parameters, are left as they are.
const asyncSafe = (handler: unknown): unknown => {
  if (Array.isArray(handler)) {
    return handler.map(asyncSafe)
  }
  return typeof handler === 'function' && handler.length < 4
    ? asyncSafeHandler(handler as RequestHandler)
    : handler
}

/**
 * A router whose routes always answer. Express 4 does not catch what an async
 * handler rejects with, so the request would never be answered. A route added
 * to this router answers 500 instead.
 */
export const asyncSafeRouter = (): Router => {
  const router = Router()
  for (const method of METHODS) {
    const add = router[method].bind(router) as (...args: unknown[]) => Router
    router[method] = (path: unknown, ...handlers: unknown[]) =>
      add(path, ...handlers.map(asyncSafe))
  }
  return router
}
