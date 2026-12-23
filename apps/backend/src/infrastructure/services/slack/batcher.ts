import { Logger } from '../../drivers/logger.js'
import { SlackMessage, slackNotifier } from './index.js'

/**
 * Passes a drain will make before giving up.
 *
 * More than one is needed because items can keep arriving while a send is
 * awaited, and they land in a fresh batch behind it. Bounded so a steady stream
 * cannot hold shutdown open forever.
 */
const MAX_DRAIN_PASSES = 5

interface SlackBatcherOptions<T> {
  /** What the items are, for log lines: "permanently failed task(s)". */
  label: string
  logger: Logger
  /** Read when a batch opens, so a changed setting applies to the next one. */
  windowMs: () => number
  /** Items held for the next batch. Any more are counted, not kept. */
  maxPending: number
  format: (items: T[], dropped: number) => SlackMessage
}

/**
 * Collects items into one Slack message per window instead of one per item, so
 * a burst cannot flood the channel or its webhook's rate limit.
 *
 * Nothing here throws: alerting must never fail the work that triggered it.
 * Items still inside the window are lost if the process dies, unless its
 * shutdown awaits `drain`.
 */
export const createSlackBatcher = <T>({
  label,
  logger,
  windowMs,
  maxPending,
  format,
}: SlackBatcherOptions<T>) => {
  let pending: T[] = []
  let flushTimer: NodeJS.Timeout | null = null

  // Items dropped for want of room since the last batch was taken. Kept so a
  // cap that silently ate a flood cannot be mistaken for a small one: the count
  // rides along in the alert.
  let droppedSinceLastBatch = 0

  // The send in progress. Tracked so a shutdown can await a send rather than
  // abort it: a batch leaves `pending` before the webhook call starts, so a
  // `process.exit` landing mid-send would take the batch with it while
  // `pending` looked empty.
  let inFlightFlush: Promise<void> | null = null

  const deliverBatch = async () => {
    flushTimer = null
    const batch = pending
    pending = []
    const dropped = droppedSinceLastBatch
    droppedSinceLastBatch = 0
    if (batch.length === 0) {
      return
    }

    const message = format(batch, dropped)
    const delivered = await slackNotifier.send(message)
    if (!delivered) {
      // Logged rather than retried: callers log each item as it arrives, and a
      // retry against a failing webhook would only hold the next batch back.
      logger.error(
        'Failed to deliver Slack alert for %d %s: %s',
        batch.length,
        label,
        message.details ?? message.title,
      )
    }
  }

  // Sends the current batch, serialised against any send already in progress.
  // Two callers can arrive at once (a window expiry and a shutdown) and each
  // takes the whole of `pending`. Run concurrently they would split one batch
  // across two messages, or lose one entirely if the process exits while the
  // second is still queued behind the first.
  const flush = (): Promise<void> => {
    const previous = inFlightFlush ?? Promise.resolve()
    const run = previous
      .catch(() => undefined)
      .then(deliverBatch)
      .catch((error) => {
        logger.error(error as Error, `Failed to flush the alert for ${label}`)
      })

    inFlightFlush = run
    void run.finally(() => {
      if (inFlightFlush === run) {
        inFlightFlush = null
      }
    })

    return run
  }

  /** Holds an item for the next batch, opening a window if none is open. */
  const add = (item: T) => {
    if (pending.length >= maxPending) {
      droppedSinceLastBatch++
      // Once per batch, not once per drop: what fills this buffer is a flood,
      // and a log line per dropped item would be one more of them.
      if (droppedSinceLastBatch === 1) {
        logger.warn(
          'Holding %d pending %s; more will be counted rather than listed until the next batch is sent',
          pending.length,
          label,
        )
      }
      // A non-empty `pending` means the window timer is already armed, so the
      // counted drops still reach the next alert.
      return
    }

    pending.push(item)

    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        void flush()
      }, windowMs())
      // Do not hold the event loop open on account of a pending alert.
      flushTimer.unref?.()
    }
  }

  /**
   * Sends everything batched, for shutdown and tests.
   *
   * Drains in passes rather than flushing once. A send already in progress has
   * taken its batch out of `pending`, so a single flush would see nothing to do
   * and let the caller exit and kill that send. And items added while a send is
   * awaited land in a fresh batch behind it.
   */
  const drain = async () => {
    for (let pass = 0; pass < MAX_DRAIN_PASSES; pass++) {
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }

      if (inFlightFlush) {
        await inFlightFlush
      }

      if (pending.length === 0) {
        return
      }

      await flush()
    }

    if (pending.length > 0) {
      logger.error(
        'Gave up flushing %d %s after %d passes; they remain in the logs only',
        pending.length,
        label,
        MAX_DRAIN_PASSES,
      )
    }
  }

  /** Drops batched state without sending. Tests only. */
  const reset = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
    }
    flushTimer = null
    pending = []
    droppedSinceLastBatch = 0
    inFlightFlush = null
  }

  return { add, drain, reset }
}
