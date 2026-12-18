import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from '@jest/globals'
import { OffchainMetadata } from '@autonomys/auto-dag-data'
import { ObjectTag, UserRole, UserWithOrganization } from '@auto-drive/models'
import { v4 } from 'uuid'
import { ObjectUseCases } from '../../../src/core/index.js'
import { reviewQueueAlerts } from '../../../src/core/objects/reviewQueueAlerts.js'
import { config } from '../../../src/config.js'
import { metadataRepository } from '../../../src/infrastructure/repositories/objects/metadata.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { FileGateway } from '../../../src/infrastructure/services/dsn/fileGateway/index.js'
import { slackNotifier } from '../../../src/infrastructure/services/slack/index.js'
import { ForbiddenError } from '../../../src/errors/index.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import { createMockUser, mockRabbitPublish } from '../../utils/mocks.js'

const createAdminUser = (): UserWithOrganization => ({
  ...createMockUser(),
  role: UserRole.Admin,
})

const createFileMetadata = (name: string): OffchainMetadata => ({
  totalSize: 100n,
  type: 'file',
  dataCid: v4(),
  totalChunks: 1,
  chunks: [],
  name,
})

/** Inserts a metadata row and returns its head cid. */
const createObject = async (rootCid: string = v4()): Promise<string> => {
  const headCid = v4()
  await metadataRepository.setMetadata(
    rootCid,
    headCid,
    createFileMetadata(`moderation-test-${headCid}`),
  )
  return headCid
}

const getTagsByRoot = async (headCid: string) => {
  const db = await getDatabase()
  const result = await db.query<{ root_cid: string; tags: string[] | null }>({
    text: 'SELECT root_cid, tags FROM metadata WHERE head_cid = $1',
    values: [headCid],
  })
  return result.rows
}

const listToBeReviewed = async (admin: UserWithOrganization) => {
  const result = await ObjectUseCases.getToBeReviewedList(admin, 1000, 0)
  expect(result.isOk()).toBe(true)
  return result._unsafeUnwrap()
}

describe('Object moderation (report / dismiss / ban / unban)', () => {
  const admin = createAdminUser()
  const regularUser = createMockUser()

  let banFileMock: jest.SpiedFunction<typeof FileGateway.banFile>
  let unbanFileMock: jest.SpiedFunction<typeof FileGateway.unbanFile>
  let slackSendMock: jest.SpiedFunction<typeof slackNotifier.send>

  const originalWebhook = config.slack.webhookUrl

  beforeAll(async () => {
    mockRabbitPublish()
    config.slack.webhookUrl = 'https://hooks.slack.example/T/B/XYZ'
    await dbMigration.up()
  })

  afterAll(async () => {
    reviewQueueAlerts.reset()
    config.slack.webhookUrl = originalWebhook
    await dbMigration.down()
  })

  beforeEach(() => {
    banFileMock = jest.spyOn(FileGateway, 'banFile').mockResolvedValue()
    unbanFileMock = jest.spyOn(FileGateway, 'unbanFile').mockResolvedValue()
    slackSendMock = jest.spyOn(slackNotifier, 'send').mockResolvedValue(true)
  })

  describe('reportObject', () => {
    it.each([
      ['signed out', null],
      ['signed in', regularUser],
    ])(
      'tags the object as reported and surfaces it in the review queue (%s)',
      async (_, reporter) => {
        const cid = await createObject()

        await ObjectUseCases.reportObject(cid, reporter)

        const metadata = await metadataRepository.getMetadata(cid)
        expect(metadata?.tags).toContain(ObjectTag.ToBeReviewed)
        expect(await listToBeReviewed(admin)).toContain(cid)
      },
    )

    it('a signed-in report of a dismissed file clears the dismissal and resurfaces it', async () => {
      const cid = await createObject()
      await ObjectUseCases.reportObject(cid, null)
      const dismissed = await ObjectUseCases.dismissReport(admin, cid)
      expect(dismissed.isOk()).toBe(true)
      expect(await listToBeReviewed(admin)).not.toContain(cid)

      await ObjectUseCases.reportObject(cid, regularUser)

      const metadata = await metadataRepository.getMetadata(cid)
      expect(metadata?.tags).not.toContain(ObjectTag.ReportDismissed)
      expect(await listToBeReviewed(admin)).toContain(cid)
    })

    it('a signed-out report of a dismissed file changes nothing', async () => {
      const cid = await createObject()
      await ObjectUseCases.reportObject(cid, null)
      await ObjectUseCases.dismissReport(admin, cid)
      const tagsBefore = await getTagsByRoot(cid)

      await ObjectUseCases.reportObject(cid, null)

      expect(await getTagsByRoot(cid)).toEqual(tagsBefore)
      expect(tagsBefore[0].tags).toContain(ObjectTag.ReportDismissed)
      expect(await listToBeReviewed(admin)).not.toContain(cid)
    })

    it('reporting twice does not duplicate the reported tag', async () => {
      const cid = await createObject()

      await ObjectUseCases.reportObject(cid, null)
      await ObjectUseCases.reportObject(cid, null)

      const metadata = await metadataRepository.getMetadata(cid)
      expect(
        metadata?.tags?.filter((tag) => tag === ObjectTag.ToBeReviewed),
      ).toHaveLength(1)
    })

    it.each([
      ['signed out', null],
      ['signed in', regularUser],
    ])('throws for an unknown cid (%s)', async (_, reporter) => {
      await expect(ObjectUseCases.reportObject(v4(), reporter)).rejects.toThrow(
        'Object not found',
      )
    })
  })

  describe('review queue alerts', () => {
    beforeEach(() => {
      reviewQueueAlerts.reset()
      slackSendMock.mockClear()
    })

    // Alerts are batched, so a test sends its batch before reading it.
    const sentAlerts = async () => {
      await reviewQueueAlerts.flush()
      return slackSendMock.mock.calls.map(([message]) => message)
    }

    const reportAndDismiss = async (cid: string) => {
      await ObjectUseCases.reportObject(cid, null)
      await ObjectUseCases.dismissReport(admin, cid)
      await sentAlerts()
      slackSendMock.mockClear()
    }

    it.each([
      ['signed out', null, 'a signed-out visitor'],
      ['signed in', regularUser, 'a signed-in user'],
    ])(
      'announces a file that a report puts in the queue (%s)',
      async (_, reporter, by) => {
        const cid = await createObject()

        await ObjectUseCases.reportObject(cid, reporter)

        expect(await sentAlerts()).toEqual([
          {
            title: `:triangular_flag_on_post: File reported for review by ${by}: \`${cid}\``,
          },
        ])
      },
    )

    it('announces a file already in the queue only once', async () => {
      const cid = await createObject()

      await ObjectUseCases.reportObject(cid, null)
      await ObjectUseCases.reportObject(cid, regularUser)

      expect(await sentAlerts()).toHaveLength(1)
    })

    it('announces nothing for a signed-out report of a dismissed file', async () => {
      const cid = await createObject()
      await reportAndDismiss(cid)

      await ObjectUseCases.reportObject(cid, null)

      expect(await sentAlerts()).toEqual([])
    })

    it('announces a dismissed file that a signed-in report puts back in the queue', async () => {
      const cid = await createObject()
      await reportAndDismiss(cid)

      await ObjectUseCases.reportObject(cid, regularUser)

      expect(await sentAlerts()).toHaveLength(1)
    })

    it('announces nothing for a report of a banned file', async () => {
      const cid = await createObject()
      await metadataRepository.addTag(cid, ObjectTag.Banned)

      await ObjectUseCases.reportObject(cid, regularUser)

      expect(await sentAlerts()).toEqual([])
    })

    it('announces nothing for an unknown cid', async () => {
      await expect(ObjectUseCases.reportObject(v4(), null)).rejects.toThrow()

      expect(await sentAlerts()).toEqual([])
    })

    it('sends the files reported within one window as one message', async () => {
      const first = await createObject()
      const second = await createObject()

      await ObjectUseCases.reportObject(first, null)
      await ObjectUseCases.reportObject(second, regularUser)

      expect(await sentAlerts()).toEqual([
        {
          title: ':triangular_flag_on_post: 2 files reported for review',
          details: `${first} (reporter signed out)\n${second} (reporter signed in)`,
        },
      ])
    })

    it('lists ten files and counts the rest, including those over the cap', async () => {
      for (let i = 0; i < 1_005; i++) {
        reviewQueueAlerts.add({ cid: `cid-${i}`, reporterSignedIn: false })
      }

      const [message] = await sentAlerts()

      expect(message.title).toBe(
        ':triangular_flag_on_post: 1005 files reported for review',
      )
      expect(message.details?.split('\n')).toHaveLength(11)
      expect(message.details).toContain('… and 995 more')
    })

    it('announces nothing when Slack is not configured', async () => {
      config.slack.webhookUrl = undefined
      try {
        const cid = await createObject()

        await ObjectUseCases.reportObject(cid, null)

        expect(await sentAlerts()).toEqual([])
      } finally {
        config.slack.webhookUrl = 'https://hooks.slack.example/T/B/XYZ'
      }
    })
  })

  describe('dismissReport', () => {
    it('rejects non-admin users', async () => {
      const cid = await createObject()
      await ObjectUseCases.reportObject(cid, null)

      const result = await ObjectUseCases.dismissReport(regularUser, cid)

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ForbiddenError)
    })

    it('tags the object as dismissed and removes it from the review queue', async () => {
      const cid = await createObject()
      await ObjectUseCases.reportObject(cid, null)

      const result = await ObjectUseCases.dismissReport(admin, cid)

      expect(result.isOk()).toBe(true)
      const metadata = await metadataRepository.getMetadata(cid)
      expect(metadata?.tags).toContain(ObjectTag.ReportDismissed)
      // Regression: the exclude filter must drop rows carrying ANY excluded
      // tag — a dismissed-but-not-banned file must not reappear in the queue.
      expect(await listToBeReviewed(admin)).not.toContain(cid)
    })
  })

  describe('banObject', () => {
    it('rejects non-admin users and does not reach the gateway', async () => {
      const cid = await createObject()

      const result = await ObjectUseCases.banObject(regularUser, cid)

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ForbiddenError)
      expect(banFileMock).not.toHaveBeenCalled()
    })

    it('tags the object as banned, calls the gateway, and removes it from the review queue', async () => {
      const cid = await createObject()
      await ObjectUseCases.reportObject(cid, null)

      const result = await ObjectUseCases.banObject(admin, cid)

      expect(result.isOk()).toBe(true)
      expect(banFileMock).toHaveBeenCalledWith(cid)
      const metadata = await metadataRepository.getMetadata(cid)
      expect(metadata?.tags).toContain(ObjectTag.Banned)
      // Regression: banned-but-not-dismissed files must be excluded too.
      expect(await listToBeReviewed(admin)).not.toContain(cid)
    })

    it('banning twice does not duplicate the banned tag', async () => {
      const cid = await createObject()

      await ObjectUseCases.banObject(admin, cid)
      await ObjectUseCases.banObject(admin, cid)

      const metadata = await metadataRepository.getMetadata(cid)
      expect(
        metadata?.tags?.filter((tag) => tag === ObjectTag.Banned),
      ).toHaveLength(1)
    })
  })

  describe('unbanObject', () => {
    it('rejects non-admin users and does not reach the gateway', async () => {
      const cid = await createObject()
      await ObjectUseCases.banObject(admin, cid)

      const result = await ObjectUseCases.unbanObject(regularUser, cid)

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ForbiddenError)
      expect(unbanFileMock).not.toHaveBeenCalled()
    })

    it('unbans at the gateway and removes the banned tag', async () => {
      const cid = await createObject()
      await ObjectUseCases.banObject(admin, cid)

      const result = await ObjectUseCases.unbanObject(admin, cid)

      expect(result.isOk()).toBe(true)
      expect(unbanFileMock).toHaveBeenCalledWith(cid)
      const metadata = await metadataRepository.getMetadata(cid)
      expect(metadata?.tags).not.toContain(ObjectTag.Banned)
    })

    it('keeps the banned tag when the gateway call fails (fails closed)', async () => {
      const cid = await createObject()
      await ObjectUseCases.banObject(admin, cid)
      unbanFileMock.mockRejectedValue(new Error('gateway unreachable'))

      await expect(ObjectUseCases.unbanObject(admin, cid)).rejects.toThrow(
        'gateway unreachable',
      )

      // The DB must not claim the file is unbanned while the gateway still
      // bans it — otherwise the UI re-enables the file and the gateway's
      // state silently re-tags it later.
      const metadata = await metadataRepository.getMetadata(cid)
      expect(metadata?.tags).toContain(ObjectTag.Banned)
    })
  })

  describe('multi-row objects (same head cid under several roots)', () => {
    it('ban and unban apply to every row of the head cid', async () => {
      // Content dedup can store the same head_cid under several root_cids
      // (e.g. a file uploaded standalone and inside a folder). Rows created
      // after a moderation action inherit the head's tags on insert.
      const cid = await createObject()
      await ObjectUseCases.banObject(admin, cid)

      // A new row for the same content appears after the ban and must
      // inherit the banned state rather than start as a clean row.
      await metadataRepository.setMetadata(
        v4(),
        cid,
        createFileMetadata('moderation-test-nested-copy'),
      )
      let rows = await getTagsByRoot(cid)
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(row.tags).toContain(ObjectTag.Banned)
      }

      // Re-banning must not duplicate the tag on any row.
      await ObjectUseCases.banObject(admin, cid)
      rows = await getTagsByRoot(cid)
      for (const row of rows) {
        expect(
          row.tags?.filter((tag) => tag === ObjectTag.Banned),
        ).toHaveLength(1)
      }

      // Unban must clear the tag on ALL rows, regardless of which row the
      // pre-update read happens to see first.
      const result = await ObjectUseCases.unbanObject(admin, cid)
      expect(result.isOk()).toBe(true)
      rows = await getTagsByRoot(cid)
      for (const row of rows) {
        expect(row.tags ?? []).not.toContain(ObjectTag.Banned)
      }
    })

    it('re-reporting a banned file with a late-added row keeps it out of the review queue', async () => {
      // Regression for the dual-membership hole: banned content re-uploaded
      // under a new root used to create a clean row, and a subsequent report
      // tagged that row 'reported' without 'banned' — making the same cid
      // show up both as pending (via the clean row) and banned (via the old
      // rows). With tag inheritance on insert, every row carries 'banned',
      // so the report changes nothing about queue membership.
      const cid = await createObject()
      await ObjectUseCases.reportObject(cid, null)
      await ObjectUseCases.banObject(admin, cid)

      await metadataRepository.setMetadata(
        v4(),
        cid,
        createFileMetadata('moderation-test-reupload'),
      )
      await ObjectUseCases.reportObject(cid, null)

      const rows = await getTagsByRoot(cid)
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(row.tags).toContain(ObjectTag.Banned)
        expect(row.tags).toContain(ObjectTag.ToBeReviewed)
      }
      expect(await listToBeReviewed(admin)).not.toContain(cid)
    })

    it('lists a multi-row head cid only once in the review queue', async () => {
      const cid = await createObject()
      await metadataRepository.setMetadata(
        v4(),
        cid,
        createFileMetadata('moderation-test-second-root'),
      )

      await ObjectUseCases.reportObject(cid, null)

      const cids = await listToBeReviewed(admin)
      expect(cids.filter((c) => c === cid)).toHaveLength(1)
    })
  })

  describe('getToBeReviewedList', () => {
    it('rejects non-admin users', async () => {
      const result = await ObjectUseCases.getToBeReviewedList(
        regularUser,
        10,
        0,
      )

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ForbiddenError)
    })

    it('lists only reported files that are neither banned nor dismissed', async () => {
      const pendingCid = await createObject()
      const bannedCid = await createObject()
      const dismissedCid = await createObject()
      const untouchedCid = await createObject()

      await ObjectUseCases.reportObject(pendingCid, null)
      await ObjectUseCases.reportObject(bannedCid, null)
      await ObjectUseCases.reportObject(dismissedCid, null)
      await ObjectUseCases.banObject(admin, bannedCid)
      await ObjectUseCases.dismissReport(admin, dismissedCid)

      const cids = await listToBeReviewed(admin)

      expect(cids).toContain(pendingCid)
      expect(cids).not.toContain(bannedCid)
      expect(cids).not.toContain(dismissedCid)
      expect(cids).not.toContain(untouchedCid)
    })
  })
})
