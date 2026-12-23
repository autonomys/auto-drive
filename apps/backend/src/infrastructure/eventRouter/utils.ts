import { createLogger } from '../drivers/logger.js'
import { Queue, Rabbit } from '../drivers/rabbit.js'
import { EventRouter } from './index.js'
import { Task, TaskSchema } from './tasks.js'
import { redactConfiguredUrls } from '../../shared/utils/redactUrls.js'
import { withTimeout, TimeoutError } from '../../shared/utils/timeout.js'

const logger = createLogger('eventRouter:utils')

type Handler = (task: Task, signal: AbortSignal) => Promise<unknown>

export const createHandlerWithRetries =
  (
    handler: Handler,
    {
      errorPublishQueue,
      errorRetries = 3,
      taskTimeoutMs = 0,
    }: {
      errorPublishQueue: Queue | null
      errorRetries?: number
      taskTimeoutMs?: number
    },
  ) =>
  async (obj: unknown) => {
    const parsingResult = TaskSchema.safeParse(obj)
    if (!parsingResult.success) {
      logger.error(parsingResult.error as Error, 'Invalid task')
      return
    }

    const abortController = new AbortController()

    try {
      const handlerPromise = handler(parsingResult.data, abortController.signal)
      if (taskTimeoutMs > 0) {
        await withTimeout(
          handlerPromise,
          taskTimeoutMs,
          `task:${parsingResult.data.id}`,
          abortController,
        )
      } else {
        await handlerPromise
      }
    } catch (error) {
      if (!abortController.signal.aborted) {
        abortController.abort(error)
      }
      if (error instanceof TimeoutError) {
        logger.warn(
          'Task %s timed out after %dms (retriesLeft=%d)',
          parsingResult.data.id,
          taskTimeoutMs,
          parsingResult.data.retriesLeft,
        )
      }
      if (parsingResult.data.retriesLeft > 0) {
        const newTask = {
          ...parsingResult.data,
          retriesLeft: parsingResult.data.retriesLeft - 1,
        }
        EventRouter.publish(newTask)
      } else {
        if (errorPublishQueue) {
          Rabbit.publish(errorPublishQueue, {
            ...parsingResult.data,
            retriesLeft: errorRetries,
            // The reason is carried on the message, not just logged: the error
            // queues are the only record that a task died, and a consumer that
            // can name the task but not why it failed cannot be acted on.
            //
            // Redacted here because the worker that reads it may run on a host
            // where the endpoint URL it quotes is not configured.
            error: redactConfiguredUrls(
              error instanceof Error ? error.message : String(error),
            ),
            failedAt: new Date().toISOString(),
          })
        }
        logger.error(error as Error, 'Task failed')
      }
    }
  }
