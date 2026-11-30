import {
  Account,
  UserWithOrganization,
  isPartnerEndUser,
} from '@auto-drive/models'
import { interactionsRepository } from '../../infrastructure/repositories/objects/interactions.js'
import { Executor } from '../../infrastructure/drivers/pg.js'
import { sendMetricToVictoria } from '../../infrastructure/drivers/vmetrics.js'
import { PaymentRequiredError } from '../../errors/index.js'
import { stampCustomerReference } from '../uploads/customerReference.js'
import { config } from '../../config.js'

type EndUserEvent =
  | 'enrolled'
  | 'uploaded'
  | 'quota_refused'
  | 'daily_limit_refused'

/**
 * Counts what partner end users do, for alerting (#995): enrolments (`count`
 * people), uploads (`bytes`), the uploads their quota refused and the uploads
 * the account's daily upload limit refused (anyone's, staff included).
 */
export const sendEndUserMetric = (
  organizationId: string,
  event: EndUserEvent,
  fields: { count: number; bytes?: bigint },
): void => {
  sendMetricToVictoria({
    measurement: 'auto_drive_partner_end_users',
    tags: {
      chain: config.monitoring.metricEnvironmentTag,
      organization_id: organizationId,
      event,
    },
    fields,
  })
}

/**
 * A partner end user's upload quota: their own if the partner set one,
 * otherwise the account's default, otherwise its per-person maximum, and
 * never more than that maximum, so lowering it applies to everyone already
 * enrolled.
 */
export const effectiveQuotaBytes = (
  user: Pick<UserWithOrganization, 'uploadQuotaBytes'>,
  account: Pick<Account, 'maxEndUserQuotaBytes' | 'defaultEndUserQuotaBytes'>,
): bigint => {
  const max = BigInt(account.maxEndUserQuotaBytes)
  const own = user.uploadQuotaBytes ?? account.defaultEndUserQuotaBytes
  return own != null && BigInt(own) < max ? BigInt(own) : max
}

/**
 * Refuses, with a 402, an upload of `bytes` that would take a partner end
 * user past their quota or the account past its daily upload limit, or with
 * `bytes` null (the size is not known yet) one that has none of either left.
 * Pass the transaction that charges the upload, which must hold
 * accountsRepository.lockForUploads, to check it race-free.
 */
export const checkUploadLimits = async (
  user: UserWithOrganization,
  account: Account,
  bytes: bigint | null,
  executor?: Executor,
): Promise<void> => {
  if (isPartnerEndUser(user)) {
    checkEndUserSetUp(account)
    await checkEndUserQuota(user, account, bytes, executor)
  }
  await checkDailyUploadLimit(account, bytes, executor)
}

/**
 * Refuses, with a 402 that names what is missing, an end user's upload before
 * the partner's admins have set a per-person maximum above 0 and set the daily
 * upload limit or switched it off.
 */
const checkEndUserSetUp = (account: Account): void => {
  const missing = [
    ...(account.maxEndUserQuotaBytes === 0
      ? ['the per-person maximum (now 0 bytes)']
      : []),
    ...(account.dailyUploadLimitBytes === null && !account.dailyUploadLimitOff
      ? ['the daily upload limit, or switch it off']
      : []),
  ]
  if (missing.length > 0) {
    throw new PaymentRequiredError(
      'The organization\'s end users can\'t upload until its admins set ' +
        missing.join(' and '),
    )
  }
}

/**
 * The quota is a total: every byte the end user ever uploaded counts, removed
 * files included.
 */
const checkEndUserQuota = async (
  user: UserWithOrganization,
  account: Account,
  bytes: bigint | null,
  executor?: Executor,
): Promise<void> => {
  const quota = effectiveQuotaBytes(user, account)
  const used = await interactionsRepository.getUploadedBytesByCustomerReference(
    account.id,
    stampCustomerReference(user, null) as string,
    executor,
  )
  if (bytes === null ? used >= quota : used + bytes > quota) {
    sendEndUserMetric(account.organizationId, 'quota_refused', { count: 1 })
    throw new PaymentRequiredError(
      `This upload would exceed the end user's upload quota of ${quota} ` +
        `bytes (${used} bytes used)`,
    )
  }
}

/**
 * The daily upload limit counts every upload charged to the account in the
 * last 24 hours. Until a partner's admins set it, it limits nobody: their end
 * users are refused before this.
 */
const checkDailyUploadLimit = async (
  account: Account,
  bytes: bigint | null,
  executor?: Executor,
): Promise<void> => {
  if (account.dailyUploadLimitOff || account.dailyUploadLimitBytes === null) {
    return
  }

  const limit = BigInt(account.dailyUploadLimitBytes)
  const used = await interactionsRepository.getUploadedBytesInLast24Hours(
    account.id,
    executor,
  )
  if (bytes === null ? used >= limit : used + bytes > limit) {
    sendEndUserMetric(account.organizationId, 'daily_limit_refused', {
      count: 1,
    })
    throw new PaymentRequiredError(
      'This upload would exceed the account\'s daily upload limit of ' +
        `${limit} bytes (${used} bytes uploaded in the last 24 hours)`,
    )
  }
}
