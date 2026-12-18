import { config } from '../../config.js'
import { createLogger } from '../../infrastructure/drivers/logger.js'
import {
  SlackMessage,
  slackNotifier,
} from '../../infrastructure/services/slack/index.js'
import { createSlackBatcher } from '../../infrastructure/services/slack/batcher.js'

const logger = createLogger('useCases:objects:reviewQueueAlerts')

/** A file that a user's report has just put in the moderation review queue. */
interface FileAwaitingReview {
  cid: string
  reporterSignedIn: boolean
}

const MAX_LISTED_FILES = 10
// Anyone can report a file, so this bounds the heap during a flood; the
// overflow is still counted in the alert.
const MAX_PENDING_FILES = 1_000

const formatBatch = (
  files: FileAwaitingReview[],
  dropped: number,
): SlackMessage => {
  if (files.length === 1 && dropped === 0) {
    const [{ cid, reporterSignedIn }] = files
    const reporter = reporterSignedIn
      ? 'a signed-in user'
      : 'a signed-out visitor'
    return {
      title: `:triangular_flag_on_post: File reported for review by ${reporter}: \`${cid}\``,
    }
  }

  const total = files.length + dropped
  const listed = files.slice(0, MAX_LISTED_FILES)
  const lines = listed.map(
    ({ cid, reporterSignedIn }) =>
      `${cid} (reporter ${reporterSignedIn ? 'signed in' : 'signed out'})`,
  )
  if (total > listed.length) {
    lines.push(`… and ${total - listed.length} more`)
  }

  return {
    title: `:triangular_flag_on_post: ${total} files reported for review`,
    details: lines.join('\n'),
  }
}

const batcher = createSlackBatcher<FileAwaitingReview>({
  label: 'file(s) awaiting review',
  logger,
  windowMs: () => config.slack.reviewQueueAlertWindowMs,
  maxPending: MAX_PENDING_FILES,
  format: formatBatch,
})

/** Slack alerts for files entering the moderation review queue. */
export const reviewQueueAlerts = {
  add: (file: FileAwaitingReview) => {
    if (slackNotifier.isEnabled()) {
      batcher.add(file)
    }
  },
  flush: batcher.drain,
  reset: batcher.reset,
}
