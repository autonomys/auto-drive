import 'dotenv/config'
import cors from 'cors'
import { userController } from './controllers/user.js'
import { config } from './config.js'
import { createLogger } from './drivers/logger.js'
import express, { Request, Response, NextFunction } from 'express'
import {
  enrollmentBodyParser,
  organizationController,
} from './controllers/organization.js'

const logger = createLogger('auth:server')

const app = express()

app.post('/organizations/:organizationId/end-users', enrollmentBodyParser)
app.use(express.json())
app.use(express.urlencoded({ extended: true }))
app.use((req: Request, res: Response, next: NextFunction) => {
  const start = Date.now()
  logger.trace('START %s %s', req.method, req.url)
  res.on('finish', () => {
    const ms = Date.now() - start
    logger.trace('END   %s %s %d %dms', req.method, req.url, res.statusCode, ms)
  })
  next()
})

if (config.corsAllowedOrigins) {
  app.use(
    cors({
      origin: config.corsAllowedOrigins,
    }),
  )
}

app.get('/health', (_req: Request, res: Response) => {
  res.sendStatus(204)
})

app.use('/users', userController)
app.use('/organizations', organizationController)

if (!config.sessionExchangeSecret) {
  logger.warn(
    'SESSION_EXCHANGE_SECRET is not set: Google, Discord and GitHub sign-ins are refused',
  )
}
const { google, discord, github } = config.oauthClients
const unsetOAuthClients = [
  !google.id && 'GOOGLE_AUTH_CLIENT_ID',
  !discord.id && 'DISCORD_AUTH_CLIENT_ID',
  !github.id && 'GITHUB_AUTH_CLIENT_ID',
  !github.secret && 'GITHUB_AUTH_CLIENT_SECRET',
].filter(Boolean)
if (unsetOAuthClients.length > 0) {
  logger.warn(
    '%s not set: sign-ins with those providers are refused',
    unsetOAuthClients.join(', '),
  )
}

app.listen(config.port, () => {
  logger.info('Server is running on port %d', config.port)
})

export { app }
