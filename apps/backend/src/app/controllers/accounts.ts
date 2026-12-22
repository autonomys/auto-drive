import { Router, Request, Response } from 'express'
import {
  handleAuth,
  requireApiKeyScope,
} from '../../infrastructure/services/auth/express.js'
import { AccountsUseCases } from '../../core/users/accounts.js'
import {
  USAGE_INTERACTIONS_CSV_HEADER,
  USAGE_REPORT_TABLES,
  UsageReportsUseCases,
} from '../../core/users/usageReports.js'
import { asyncSafeHandler } from '../../shared/utils/express.js'
import { createLogger } from '../../infrastructure/drivers/logger.js'
import {
  handleInternalError,
  handleInternalErrorResult,
} from '../../shared/utils/neverthrow.js'
import { handleError } from '../../errors/index.js'
import { AccountModel, ApiKeyScope } from '@auto-drive/models'
import { z } from 'zod'
import { serializeCredit } from './credits.js'

const logger = createLogger('http:controllers:accounts')

// `new Date` rolls an impossible day over (2026-02-30 is 2 March), so the day
// is checked on its own.
const isCalendarDay = (value: string) => {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

// A UTC instant: a date, or a date and time with Z or an offset.
const instant = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/,
    'must be an ISO 8601 date, or a date and time with Z or an offset',
  )
  .transform((value, ctx) => {
    const date = new Date(value)
    if (Number.isNaN(date.getTime()) || !isCalendarDay(value)) {
      ctx.addIssue({ code: 'custom', message: 'is not a valid date' })
      return z.NEVER
    }
    return date
  })

const reportRange = z.object({ from: instant, to: instant })

// Names each invalid parameter, e.g. "from: is not a valid date".
const queryError = (error: z.ZodError) =>
  error.issues
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ')

const reportFileName = (
  report: { accountId: string; from: Date | string; to: Date | string },
  table: string,
) => {
  const day = (time: Date | string) => new Date(time).toISOString().slice(0, 10)
  return `usage-${report.accountId}-${day(report.from)}-${day(report.to)}-${table}.csv`
}

// Writes a chunk, waiting while the client is slow so a large export is not
// buffered in memory, or until it has gone. Once it has gone, 'close' has
// already fired, so there is nothing to wait for.
const write = async (res: Response, chunk: string) => {
  if (res.destroyed) return
  if (res.write(chunk)) return
  await new Promise<void>((resolve) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.on('drain', done)
    res.on('close', done)
  })
}

export const accountController = Router()

accountController.get(
  '/@me',
  // The account's own figures, and its ID for the usage report routes.
  requireApiKeyScope(ApiKeyScope.Usage),
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const accountInfo = await handleInternalError(
      AccountsUseCases.getAccountInfo(user),
      'Failed to get account info',
    )
    if (accountInfo.isErr()) {
      logger.error('Failed to get account info', accountInfo.error)
      handleError(accountInfo.error, res)
      return
    }

    logger.trace('account info', accountInfo.value)
    res.json(accountInfo.value)
  }),
)

accountController.post(
  '/list',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const userPublicIds = z
      .array(z.string())
      .max(100)
      .safeParse(req.body.userPublicIds)
    if (!userPublicIds.success) {
      res
        .status(400)
        .json({ error: 'userPublicIds must be an array of strings' })
      return
    }

    const accountByPublicId = await handleInternalErrorResult(
      AccountsUseCases.getUserListAccount(user, userPublicIds.data),
      'Failed to get user list accounts',
    )
    if (accountByPublicId.isErr()) {
      logger.error('Failed to get user list accounts', accountByPublicId.error)
      handleError(accountByPublicId.error, res)
      return
    }

    logger.trace('User list accounts', accountByPublicId.value)
    res.json(accountByPublicId.value)
  }),
)

// Admin-only: find accounts by partial user publicId, account ID or
// organization ID. Each result carries the matching user.
accountController.get(
  '/admin/search',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const query = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    if (!query) {
      res.status(400).json({ error: 'Missing query parameter `q`' })
      return
    }

    const result = await handleInternalErrorResult(
      AccountsUseCases.adminSearchAccounts(user, query),
      'Failed to search accounts',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.json(result.value)
  }),
)

// Admin-only: each user's current account ID, keyed by publicId.
accountController.post(
  '/admin/by-users',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const publicIds = z.array(z.string()).max(100).safeParse(req.body.publicIds)
    if (!publicIds.success) {
      res.status(400).json({ error: 'publicIds must be an array of strings' })
      return
    }

    const result = await handleInternalErrorResult(
      AccountsUseCases.adminGetAccountIdsByUsers(user, publicIds.data),
      'Failed to get accounts by users',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.json(result.value)
  }),
)

// Admin-only: the account of an organization, with its members.
accountController.get(
  '/admin/by-organization/:organizationId',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalErrorResult(
      AccountsUseCases.adminGetAccountByOrganization(
        user,
        req.params.organizationId,
      ),
      'Failed to get account',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.json(result.value)
  }),
)

// Admin-only: the history of changes to an account's terms.
accountController.get(
  '/admin/:id/terms-changes',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalErrorResult(
      AccountsUseCases.adminGetTermsChanges(user, req.params.id),
      'Failed to get account terms changes',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.json(result.value)
  }),
)

// Admin-only: the account's free credit batches, newest first.
accountController.get(
  '/admin/:id/free-credits',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalErrorResult(
      AccountsUseCases.adminGetFreeCredits(user, req.params.id),
      'Failed to get free credits',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.json(result.value.map(serializeCredit))
  }),
)

// Admin-only: grants a partner account one-time free upload credits.
accountController.post(
  '/admin/:id/free-credits',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const grant = z
      .object({
        uploadBytes: z.number().int().positive().safe(),
        expiresInDays: z.number().int().min(1).max(36500).optional(),
        reason: z.string().trim().min(1).max(500),
      })
      .safeParse(req.body)
    if (!grant.success) {
      res.status(400).json({ error: queryError(grant.error) })
      return
    }

    const result = await handleInternalErrorResult(
      AccountsUseCases.grantFreeCredits(user, req.params.id, grant.data),
      'Failed to grant free credits',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.status(201).json(serializeCredit(result.value))
  }),
)

// Admin-only: headline usage figures for each account with activity in
// [from, to), most upload bytes first. `partnersOnly=true` lists partner
// accounts only.
accountController.get(
  '/admin/usage',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const query = reportRange
      .extend({
        partnersOnly: z.enum(['true', 'false']).default('false'),
        limit: z.coerce.number().int().min(1).max(1000).default(100),
      })
      .safeParse(req.query)
    if (!query.success) {
      res.status(400).json({ error: queryError(query.error) })
      return
    }

    const { from, to, partnersOnly, limit } = query.data
    const result = await handleInternalErrorResult(
      UsageReportsUseCases.adminGetAccountUsageSummaries(
        user,
        { from, to },
        { partnersOnly: partnersOnly === 'true', limit },
      ),
      'Failed to get account usage',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.json(result.value)
  }),
)

// Admin-only: one account by account ID, with its members.
accountController.get(
  '/admin/:id',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalErrorResult(
      AccountsUseCases.adminGetAccount(user, req.params.id),
      'Failed to get account',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.json(result.value)
  }),
)

// The account's usage over [from, to), for members of its organisation and
// Auto Drive admins: JSON, or one of its tables as CSV
// (`format=csv&table=summary|apiKeys|customerReferences|purchases|freeCredits`).
accountController.get(
  '/:accountId/usage-report',
  requireApiKeyScope(ApiKeyScope.Usage),
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const query = reportRange
      .extend({
        format: z.enum(['json', 'csv']).default('json'),
        table: z.enum(USAGE_REPORT_TABLES).optional(),
      })
      .refine((q) => q.format === 'json' || !!q.table, {
        message: `format=csv needs one of ${USAGE_REPORT_TABLES.join('|')}`,
        path: ['table'],
      })
      .safeParse(req.query)
    if (!query.success) {
      res.status(400).json({ error: queryError(query.error) })
      return
    }

    const { from, to, format, table } = query.data
    const result = await handleInternalErrorResult(
      UsageReportsUseCases.getUsageReport(user, req.params.accountId, {
        from,
        to,
      }),
      'Failed to get usage report',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    if (format === 'json' || !table) {
      res.json(result.value)
      return
    }
    res
      .type('text/csv')
      .attachment(reportFileName(result.value, table))
      .send(UsageReportsUseCases.usageReportCsv(result.value, table))
  }),
)

// Every interaction behind the usage report, oldest first, streamed as JSON
// (an array) or CSV (`format=csv`).
accountController.get(
  '/:accountId/usage-report/interactions',
  requireApiKeyScope(ApiKeyScope.Usage),
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const query = reportRange
      .extend({ format: z.enum(['json', 'csv']).default('json') })
      .safeParse(req.query)
    if (!query.success) {
      res.status(400).json({ error: queryError(query.error) })
      return
    }

    const { from, to, format } = query.data
    const result = await handleInternalErrorResult(
      UsageReportsUseCases.getUsageInteractions(user, req.params.accountId, {
        from,
        to,
      }),
      'Failed to get usage interactions',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    const csv = format === 'csv'
    if (csv) {
      res
        .type('text/csv')
        .attachment(
          reportFileName(
            { accountId: req.params.accountId, ...result.value },
            'interactions',
          ),
        )
    } else {
      res.type('application/json')
    }

    // Headers are sent with the first write, so a failure after it can only
    // cut the response short.
    try {
      await write(res, csv ? USAGE_INTERACTIONS_CSV_HEADER : '[')
      let first = true
      for await (const page of result.value.pages) {
        if (res.destroyed) return
        const chunk = csv
          ? UsageReportsUseCases.usageInteractionsCsv(page)
          : page.map((i) => JSON.stringify(i)).join(',')
        await write(res, first || csv ? chunk : `,${chunk}`)
        first = false
      }
      res.end(csv ? undefined : ']')
    } catch (error) {
      logger.error(error, 'Failed to stream usage interactions')
      res.destroy(error as Error)
    }
  }),
)

accountController.get(
  '/ranking',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const query = z
      .object({ limit: z.coerce.number().int().min(1).max(1000).default(10) })
      .safeParse(req.query)
    if (!query.success) {
      res.status(400).json({ error: queryError(query.error) })
      return
    }

    const { limit } = query.data
    const type = req.query.type === 'download' ? 'download' : 'upload'

    const fromDate = req.query.from
      ? new Date(parseInt(req.query.from as string))
      : null
    const toDate = req.query.to
      ? new Date(parseInt(req.query.to as string))
      : null

    if (fromDate && toDate && fromDate >= toDate) {
      return res.status(400).json({ error: 'Invalid date range' })
    }

    const accounts = await handleInternalErrorResult(
      AccountsUseCases.getTopAccounts(user, {
        limit,
        fromDate,
        toDate,
        type,
      }),
      'Failed to get top accounts',
    )
    if (accounts.isErr()) {
      logger.error('Failed to get top accounts', accounts.error)
      handleError(accounts.error, res)
      return
    }

    res.json(accounts.value)
  }),
)

accountController.post(
  '/update',
  asyncSafeHandler(async (req: Request, res: Response) => {
    const executor = await handleAuth(req, res)
    if (!executor) {
      return
    }

    const { accountId, uploadLimit, downloadLimit, model } = req.body

    if (typeof accountId !== 'string') {
      res.status(400).json({
        error: 'Missing or invalid attribute `accountId` in body',
      })
      return
    }

    if (typeof uploadLimit !== 'number') {
      res.status(400).json({
        error: 'Missing or invalid attribute `uploadLimit` in body',
      })
      return
    }

    if (typeof downloadLimit !== 'number') {
      res.status(400).json({
        error: 'Missing or invalid attribute `downloadLimit` in body',
      })
      return
    }

    const safeModel = z.nativeEnum(AccountModel).safeParse(model)
    if (!safeModel.success) {
      res.status(400).json({
        error: 'Invalid model',
      })
      return
    }

    // Overrides of the global credit terms; null clears one.
    const terms = z
      .object({
        maxPurchasedBytes: z
          .number()
          .int()
          .positive()
          .safe()
          .nullable()
          .optional(),
        creditExpiryDays: z
          .number()
          .int()
          .positive()
          .max(36500)
          .nullable()
          .optional(),
        monthlyFreeUploadBytes: z
          .number()
          .int()
          .nonnegative()
          .safe()
          .optional(),
        endUserDownloadMultiple: z
          .number()
          .int()
          .nonnegative()
          .max(1000)
          .optional(),
        reason: z.string().trim().max(500).optional(),
      })
      .safeParse(req.body)
    if (!terms.success) {
      res.status(400).json({
        error:
          'Invalid `maxPurchasedBytes`, `creditExpiryDays`, `monthlyFreeUploadBytes`, `endUserDownloadMultiple` or `reason` in body',
      })
      return
    }

    const updateResult = await handleInternalErrorResult(
      AccountsUseCases.updateAccount(
        executor,
        accountId,
        safeModel.data,
        uploadLimit,
        downloadLimit,
        terms.data,
      ),
      'Failed to update account',
    )
    if (updateResult.isErr()) {
      logger.error('Failed to update account', updateResult.error)
      handleError(updateResult.error, res)
      return
    }

    logger.debug('Account updated', updateResult.value)
    res.json(updateResult.value)
  }),
)
