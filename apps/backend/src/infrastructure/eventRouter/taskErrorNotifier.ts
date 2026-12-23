import { z } from 'zod'
import { config } from '../../config.js'
import { redactConfiguredUrls } from '../../shared/utils/redactUrls.js'
import { createLogger } from '../drivers/logger.js'
import { slackNotifier } from '../services/slack/index.js'
import { createSlackBatcher } from '../services/slack/batcher.js'

const logger = createLogger('eventRouter:taskErrorNotifier')

/**
 * Shape of a message on an error queue: the original task plus the failure
 * context added when its retries ran out.
 *
 * Deliberately permissive — this is not re-validated against `TaskSchema`. A
 * message that no longer parses as a known task is exactly the kind of thing
 * worth alerting on, so rejecting it here would hide it.
 */
const FailedTaskSchema = z.object({
  id: z.string(),
  params: z.record(z.unknown()).optional(),
  error: z.string().optional(),
  failedAt: z.string().optional(),
})

export type FailedTask = z.infer<typeof FailedTaskSchema>

interface PendingFailure {
  queue: string
  task: FailedTask
}

/**
 * Caps on the size of an alert body.
 *
 * Slack truncates a message past 40,000 characters, and a wall of text stops
 * being readable long before that. The number of items is already capped by
 * `alertMaxItems`, but neither half of the product is otherwise bounded: a
 * reason is whatever `Error.message` a library produced — a polkadot RPC error
 * can carry a hex-encoded extrinsic — and `alertMaxItems` is an environment
 * variable somebody may well raise mid-incident, which is when batches are
 * largest.
 *
 * Nothing is lost to a clamp: every failure is logged in full as it arrives,
 * and a batch that fails to deliver is logged in full as well.
 */
const MAX_REASON_CHARS = 500
const MAX_DETAILS_CHARS = 8000

/**
 * Ceiling on failures held for the next batch.
 *
 * The character caps above bound the *message*; this bounds the *heap*. Nothing
 * else does: a batching window is 30 minutes by default, and a poison-message
 * loop can dead-letter at a rate limited only by how fast the broker redelivers —
 * every one of which is retained here, with its params, until the window expires.
 *
 * Sized well above any batch worth reading (the alert lists 10 by default) and
 * well below anything that troubles a worker's heap. Overflow is counted, not
 * ignored, and each failure is logged in full as it arrives regardless.
 */
const MAX_PENDING_FAILURES = 1_000

const clamp = (text: string, limit: number) =>
  text.length > limit
    ? `${text.slice(0, limit)}… [+${text.length - limit} chars, see logs]`
    : text

/**
 * Collapses a reason onto one line.
 *
 * `reason:` is a single-line field in a list of them, and an `Error.message` is
 * under no obligation to cooperate — a wrapped RPC error or anything carrying a
 * stack arrives with its own newlines, which break the layout of the entry and
 * push the rest of the batch down the message. Applied before clamping so the
 * character budget counts what a reader actually sees.
 */
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

// slackNotifier.send redacts too, but only whole URLs: one that a clamp cuts
// short no longer matches, so this has to come before the clamps.
const reasonOf = (error: string) => oneLine(redactConfiguredUrls(error))

/**
 * Best-effort identifier for the thing that failed, so an alert points at
 * something actionable rather than just a task name.
 */
const subjectOf = (task: FailedTask): string => {
  const params = task.params ?? {}
  for (const key of ['cid', 'downloadId', 'uploadId']) {
    const value = params[key]
    if (typeof value === 'string' && value) {
      return `${key}=${value}`
    }
  }
  if (Array.isArray(params.nodes)) {
    return `nodes=${params.nodes.length}`
  }
  if (Array.isArray(params.objects)) {
    return `objects=${params.objects.length}`
  }
  return 'no subject'
}

const formatBatch = (failures: PendingFailure[], dropped: number) => {
  const countsByTask = new Map<string, number>()
  for (const { task } of failures) {
    countsByTask.set(task.id, (countsByTask.get(task.id) ?? 0) + 1)
  }

  const breakdown = [...countsByTask.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, count]) => `${id}×${count}`)
    .join(', ')

  const base =
    failures.length === 1
      ? `:warning: Task permanently failed: \`${failures[0].task.id}\``
      : `:warning: ${failures.length} tasks permanently failed (${breakdown})`
  // The headline carries the overflow too: understating a flood as a handful is
  // the one way this cap could mislead somebody triaging.
  const title = dropped > 0 ? `${base} — plus ${dropped} not recorded` : base

  const shown = failures.slice(0, config.slack.alertMaxItems)
  const lines = shown.map(({ queue, task }) =>
    [
      `[${queue}] ${task.id} ${subjectOf(task)}`,
      task.error
        ? `  reason: ${clamp(reasonOf(task.error), MAX_REASON_CHARS)}`
        : '  reason: <not recorded>',
    ].join('\n'),
  )

  // Clamped before the "and N more" markers are appended rather than after:
  // truncation takes the tail, which is where those markers would sit, and they
  // are the lines telling a reader the batch was larger than what they can see.
  const body = clamp(lines.join('\n'), MAX_DETAILS_CHARS)

  const omitted = failures.length - shown.length
  const notes = [
    omitted > 0 ? `… and ${omitted} more` : null,
    dropped > 0
      ? `… and ${dropped} dropped before batching (over ${MAX_PENDING_FAILURES}); see logs`
      : null,
  ].filter(Boolean)

  return {
    title,
    details: [body, ...notes].join('\n'),
  }
}

const batcher = createSlackBatcher<PendingFailure>({
  label: 'permanently failed task(s)',
  logger,
  windowMs: () => config.slack.alertWindowMs,
  maxPending: MAX_PENDING_FAILURES,
  format: formatBatch,
})

/**
 * Records a permanently failed task for the next batched alert.
 *
 * Resolves immediately so the queue message is acked: alerting must never hold
 * up the error queue. The trade-off is that an alert can be lost if the process
 * dies inside the batching window — acceptable for a notification, and preferable
 * to a queue that stops draining.
 */
export const handleFailedTask = async (
  queue: string,
  message: Record<string, unknown>,
): Promise<void> => {
  const parsed = FailedTaskSchema.safeParse(message)
  if (!parsed.success) {
    logger.error(
      'Unparseable message on error queue %s: %s',
      queue,
      JSON.stringify(message).slice(0, 500),
    )
    return
  }

  logger.warn(
    'Task %s on %s failed permanently (%s): %s',
    parsed.data.id,
    queue,
    subjectOf(parsed.data),
    parsed.data.error ?? '<reason not recorded>',
  )

  if (!slackNotifier.isEnabled()) {
    return
  }

  batcher.add({ queue, task: parsed.data })
}

/**
 * Sends everything batched, for shutdown and tests.
 *
 * Callers should stop the consumers first (`EventRouter.stopTaskErrors`) so
 * failures stop arriving while the final send is awaited; the batcher's drain
 * passes are belt-and-braces for messages whose handler was already running
 * when the consumer was cancelled.
 */
export const flushTaskErrorAlerts = batcher.drain

/** Drops batched state without sending. Tests only. */
export const resetTaskErrorAlerts = batcher.reset
