import { randomUUID } from 'crypto'
import { Channel, ConsumeMessage, connect } from 'amqplib'
import { config } from '../../config.js'
import { createLogger } from './logger.js'
import { withBackingOffRetries } from '../../shared/utils/retries.js'

type SubscriptionCallback = (
  message: Record<string, unknown>,
) => Promise<unknown>

export type Queue = (typeof queues)[number]

const logger = createLogger('drivers:rabbit')

// Error queues are listed here so they are asserted at channel setup and are
// valid `subscribe`/`getMessageCount` targets. They were previously created
// implicitly by `publish` alone, which left them unsubscribable — and so they
// accumulated permanently failed tasks that nobody ever read.
const queues = [
  'task-manager',
  'download-manager',
  'publish-manager',
  'payment-manager',
  'frontend-errors',
  'download-errors',
  'publish-errors',
  'payment-errors',
] as const
const subscriptions: Partial<Record<Queue, SubscriptionCallback[]>> = {}

interface ActiveConsumer {
  channel: Channel
  // Held as a promise, and stored in the same tick as the `consume` call that
  // produces it, so the entry doubles as an in-flight reservation: a second
  // caller arriving while the first `consume` is still on the wire sees it and
  // reuses it instead of opening a rival consumer.
  consumerTag: Promise<string>
}

/**
 * The consumer currently serving each callback, per queue.
 *
 * A reconnect re-subscribes every stored callback on a fresh channel and discards
 * the new unsubscribe handles (see `getChannel`), so a handle that closed over its
 * own channel and consumer tag went stale the moment the connection bounced:
 * cancelling it targeted a dead consumer on a closed channel while the live one
 * kept delivering. Unsubscribing therefore looks the consumer up here, at call
 * time, rather than capturing it at subscribe time.
 *
 * The map is also what keeps consumers unique per (queue, callback, channel) —
 * see `ensureConsumer`.
 */
const activeConsumers: Partial<
  Record<Queue, Map<SubscriptionCallback, ActiveConsumer>>
> = {}

let channelPromise: Promise<Channel> | null = null
let keepAliveInterval: NodeJS.Timeout | null = null
let reconnectTimer: NodeJS.Timeout | null = null
let reconnectAttempts = 0

const MAX_RECONNECT_DELAY_MS = 60_000

type Settlement = 'ack' | 'requeue'

interface Delivery {
  key: string | undefined
  outcome: Promise<Settlement>
}

/**
 * Deliveries handed to a callback and not yet acked or nacked, per open channel.
 * A delivery tag is only valid on the channel that issued it, and these are
 * exactly the messages the broker requeues when that channel closes.
 */
const unsettledDeliveries = new Map<Channel, Set<Delivery>>()

interface OrphanedWork {
  outcome: Promise<Settlement>
  settledAt: number | null
}

/**
 * Work still running (or just finished) in this process whose delivery died with
 * its channel, keyed by queue and message ID. A message published without an ID
 * is not tracked, and its redelivery runs again.
 *
 * The broker requeues such a message and redelivers it, normally to this process
 * right after the reconnect. Running the callback for it again would put a second
 * copy of the task beside the first, or repeat one that has just finished, so the
 * redelivery is attached to the existing work instead and settled with its
 * outcome once that work ends. Never before it ends: a crash in the meantime must
 * still leave the message on the queue.
 */
const orphanedWork = new Map<string, OrphanedWork[]>()

// How long finished work waits for its redelivery, which may have gone to
// another consumer and then never arrives here.
const ORPHANED_WORK_TTL_MS = 60 * 60 * 1000

const deliveryKey = (queue: Queue, message: ConsumeMessage) => {
  const { messageId } = message.properties
  return messageId ? `${queue}:${messageId}` : undefined
}

const pruneOrphanedWork = () => {
  const now = Date.now()
  for (const [key, entries] of orphanedWork) {
    const kept = entries.filter(
      ({ settledAt }) =>
        settledAt === null || now - settledAt < ORPHANED_WORK_TTL_MS,
    )
    if (kept.length === 0) {
      orphanedWork.delete(key)
    } else {
      orphanedWork.set(key, kept)
    }
  }
}

const orphan = ({ key, outcome }: Delivery) => {
  if (key === undefined) {
    return
  }
  pruneOrphanedWork()
  const entry: OrphanedWork = { outcome, settledAt: null }
  outcome.then(() => {
    entry.settledAt = Date.now()
  })
  orphanedWork.set(key, [...(orphanedWork.get(key) ?? []), entry])
}

const claimOrphanedWork = (key: string) => {
  pruneOrphanedWork()
  const entries = orphanedWork.get(key)
  const claimed = entries?.shift()
  if (entries?.length === 0) {
    orphanedWork.delete(key)
  }
  return claimed?.outcome
}

const orphanUnsettledDeliveries = (channel: Channel) => {
  const unsettled = unsettledDeliveries.get(channel)
  unsettledDeliveries.delete(channel)
  if (!unsettled?.size) {
    return
  }
  logger.warn(
    'RabbitMQ channel closed with %d deliveries still being handled; they keep running, and the broker will redeliver them',
    unsettled.size,
  )
  unsettled.forEach(orphan)
}

const runCallback = async (
  queue: Queue,
  callback: SubscriptionCallback,
  message: ConsumeMessage,
): Promise<Settlement> => {
  try {
    const payload = JSON.parse(message.content.toString())
    logger.debug('Received message from %s', queue)
    await callback(payload)
    logger.debug('Message processed successfully for %s', queue)
    return 'ack'
  } catch (error) {
    logger.error('Error processing message from %s', queue, error)
    return 'requeue'
  }
}

const handleDelivery = async (
  queue: Queue,
  callback: SubscriptionCallback,
  channel: Channel,
  message: ConsumeMessage,
) => {
  const key = deliveryKey(queue, message)
  const adopted =
    message.fields.redelivered && key !== undefined
      ? claimOrphanedWork(key)
      : undefined
  if (adopted) {
    logger.warn(
      'Redelivered message on %s is already being handled by this process; waiting for that run instead of starting another',
      queue,
    )
  }
  const delivery: Delivery = {
    key,
    outcome: adopted ?? runCallback(queue, callback, message),
  }
  unsettledDeliveries.get(channel)?.add(delivery)

  const settlement = await delivery.outcome

  if (!unsettledDeliveries.get(channel)?.delete(delivery)) {
    logger.warn(
      'Finished a message from %s after its channel closed; the broker has requeued it',
      queue,
    )
    return
  }
  try {
    if (settlement === 'ack') {
      channel.ack(message)
    } else {
      channel.nack(message, false, true)
    }
  } catch (error) {
    // The channel is closing but has not emitted 'close' yet, so this delivery
    // was not among the ones orphaned there. The broker requeues it all the same.
    logger.warn(
      'Could not settle a message from %s on a closing channel: %s',
      queue,
      error,
    )
    orphan(delivery)
  }
}

/**
 * Restores one registered consumer on a freshly opened channel.
 *
 * Retried rather than attempted once: nothing else re-runs this. The callback
 * stays in `subscriptions`, but the only thing that reads that list is the next
 * reconnect — and reconnects are driven by a failing keepalive, which a healthy
 * channel never produces. A `consume` that failed here therefore left the queue
 * with no reader indefinitely, and silently.
 *
 * The failure is also caught here rather than propagated. `subscribe` re-raises
 * a failed `consume` to its caller, and this call site is a bare loop with no
 * caller to return to, so the rejection reached `unhandledRejection` — which,
 * with no handler registered anywhere in the backend and Node defaulting to
 * `--unhandled-rejections=throw`, took the whole worker down.
 */
const resubscribeAfterReconnect = async (
  queue: Queue,
  callback: SubscriptionCallback,
) => {
  try {
    await withBackingOffRetries(
      async () => {
        // An unsubscribe landing mid-retry deregisters the callback; without
        // this check the next attempt would resurrect the consumer it just
        // cancelled.
        if (!subscriptions[queue]?.includes(callback)) {
          return
        }
        await subscribe(queue, callback)
      },
      { maxRetries: 3, startingDelay: 1000 },
    )
  } catch (error) {
    logger.error(
      error as Error,
      'Gave up re-subscribing %s after reconnect; it has no consumer until the next one',
      queue,
    )
  }
}

const openChannel = async (onClose: () => void): Promise<Channel> => {
  const connection = await connect(config.rabbitmq.url)
  // Both listeners are load-bearing. A broker-side channel close (such as a
  // delivery acknowledgement timeout) is emitted as 'error' on the channel; with
  // no listener there, amqplib re-raises it as 'error' on the connection, and an
  // unhandled 'error' on either one terminates the process.
  connection.on('error', (error) => {
    logger.error(error as Error, 'RabbitMQ connection error')
  })
  try {
    const channel = await connection.createChannel()
    channel.on('error', (error) => {
      logger.error(error as Error, 'RabbitMQ channel error')
    })
    unsettledDeliveries.set(channel, new Set())
    channel.on('close', () => {
      orphanUnsettledDeliveries(channel)
      // This connection only ever carries this channel. Deferred because the
      // event also fires from inside the connection's own teardown.
      setImmediate(() => connection.close().catch(() => undefined))
      onClose()
    })
    await Promise.all(queues.map((queue) => channel.assertQueue(queue)))
    await channel.prefetch(config.rabbitmq.prefetch)
    return channel
  } catch (error) {
    connection.close().catch(() => undefined)
    throw error
  }
}

// Backs off because a channel that the broker closes during setup (a queue
// redeclared with different arguments, say) would otherwise be reopened every
// second for as long as the cause lasts. Reset by any channel that opens.
const scheduleReconnect = () => {
  if (reconnectTimer) {
    return
  }
  const delay = Math.min(
    config.rabbitmq.reconnectDelayMs * 2 ** reconnectAttempts,
    MAX_RECONNECT_DELAY_MS,
  )
  reconnectAttempts++
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    getChannel().catch((error) => {
      logger.error(
        error as Error,
        'RabbitMQ reconnect failed; the keepalive will retry',
      )
    })
  }, delay)
}

const getChannel = async () => {
  if (!channelPromise) {
    const pending: Promise<Channel> = openChannel(() => {
      // By identity: close() drops the channel before closing it, and that
      // close must not reconnect.
      if (channelPromise === pending) {
        channelPromise = null
        scheduleReconnect()
      }
    })
    channelPromise = pending

    // A rejected channel must not stay cached. `getChannel` hands back whatever
    // is in `channelPromise`, so a single failed connect wedged the driver on
    // that one error for good: every later publish, subscribe and keepalive
    // replayed the same rejection and no further connection was ever attempted,
    // including after the broker came back. Cleared by identity so it cannot
    // discard a channel opened in the meantime (or one `close` already dropped).
    pending.catch(() => {
      if (channelPromise === pending) {
        channelPromise = null
      }
    })

    pending.then(
      () => {
        reconnectAttempts = 0
        for (const queue of queues) {
          // Snapshotted rather than drained: `subscribe` de-duplicates against
          // `subscriptions` itself, and emptying the list first would leave a
          // retry unable to tell a callback that is still wanted from one that
          // has since been unsubscribed.
          for (const callback of [...(subscriptions[queue] ?? [])]) {
            resubscribeAfterReconnect(queue, callback)
          }
        }
      },
      // Nothing to restore when the channel never opened, and the failure is
      // reported by whoever awaited `getChannel`. Handled all the same, so this
      // branch of the chain is not itself an unhandled rejection.
      () => {},
    )

    if (keepAliveInterval) {
      clearInterval(keepAliveInterval)
      keepAliveInterval = null
    }
    keepAliveInterval = setInterval(() => {
      // `setInterval` discards what its callback returns, so anything escaping
      // keepAlive would surface as an unhandled rejection and stop the process.
      keepAlive().catch((error) => {
        logger.error(error as Error, 'RabbitMQ keepalive failed unexpectedly')
      })
    }, config.rabbitmq.keepAliveInterval)
  }

  return channelPromise
}

const publish = async (queue: Queue, message: object) => {
  return withBackingOffRetries(
    async () => {
      const channel = await getChannel()
      channel.sendToQueue(queue, Buffer.from(JSON.stringify(message)), {
        persistent: true,
        messageId: randomUUID(),
      })
    },
    { maxRetries: 3, startingDelay: 1000 },
  )
}

const keepAlive = async () => {
  let channel: Channel
  try {
    channel = await getChannel()
  } catch (error) {
    // There is no channel to probe yet, so there is nothing for the reconnect
    // below to do either — the next tick opens a fresh one now that a rejected
    // channel is no longer cached. Caught because this runs on an interval with
    // no caller: an escaping rejection would take the worker down.
    logger.error(error as Error, 'RabbitMQ keepalive could not open a channel')
    return
  }
  try {
    // Passive check against an existing queue to keep the connection active
    await channel.checkQueue(queues[0])
    logger.debug('RabbitMQ keepalive successful')
  } catch {
    logger.warn('RabbitMQ keepalive failed, resetting channel')
    try {
      await channel.close()
    } catch {
      // ignore errors while closing a stale channel
    }
    // Not reset here: the channel's 'close' handler has already dropped it if
    // it was still current, and a reset now could discard a replacement that
    // another keepalive tick or a publish has opened since.
    // attempt immediate reconnect so next operations don't stall
    try {
      await getChannel()
    } catch (reconnectError) {
      logger.error(
        'RabbitMQ reconnect after keepalive failure failed',
        reconnectError,
      )
    }
  }
}

/**
 * Starts consuming `queue` with `callback`, or reuses the consumer already doing
 * so on this channel.
 *
 * Two paths race to establish the same consumer: the `subscribe` call itself,
 * and the re-subscribe loop `getChannel` runs once its channel resolves. On the
 * very first subscribe both fire — the callback is registered in `subscriptions`
 * before `getChannel` is even called, so the loop that is meant to restore
 * consumers after a reconnect also picks up the subscribe that is still in
 * flight. Each then called `consume` and the later one overwrote the other's
 * entry in `activeConsumers`, leaving a second live consumer that nothing held a
 * tag for: `unsubscribe`/`stopTaskErrors` cancelled one, the orphan kept
 * delivering, and on shutdown its messages landed in a batch created after the
 * final flush had already run.
 *
 * Reserving the entry synchronously — before awaiting the `consume` — closes
 * that window regardless of which path gets there first.
 */
const ensureConsumer = (
  queue: Queue,
  callback: SubscriptionCallback,
  channel: Channel,
): ActiveConsumer => {
  let consumers = activeConsumers[queue]
  if (!consumers) {
    consumers = new Map()
    activeConsumers[queue] = consumers
  }

  const existing = consumers.get(callback)
  if (existing) {
    if (existing.channel === channel) {
      return existing
    }
    // A different channel means a reconnect replaced the one this consumer lived
    // on. That channel is normally closed already (which kills its consumers),
    // but a close that failed would leave the old consumer delivering into a
    // callback nobody can stop, so cancel it best-effort before dropping it.
    existing.consumerTag
      .then((tag) => existing.channel.cancel(tag))
      .catch((error) => {
        logger.debug(
          'Could not cancel superseded consumer on %s: %s',
          queue,
          error,
        )
      })
  }

  const consumerTag = channel
    .consume(queue, async (message: ConsumeMessage | null): Promise<void> => {
      if (message) {
        await handleDelivery(queue, callback, channel, message)
      } else {
        logger.warn('No message received from %s', queue)
      }
    })
    .then((consume) => consume.consumerTag)

  const consumer: ActiveConsumer = { channel, consumerTag }
  consumers.set(callback, consumer)

  // A failed `consume` must not leave its reservation behind, or a later
  // subscribe on this same channel would hand back a consumer that never
  // existed. Also marks the rejection handled — `subscribe` re-raises it to its
  // own caller.
  consumerTag.catch(() => {
    if (consumers.get(callback) === consumer) {
      consumers.delete(callback)
    }
  })

  return consumer
}

const subscribe = async (
  queue: Queue,
  callback: (message: Record<string, unknown>) => Promise<unknown>,
) => {
  if (!subscriptions[queue]) {
    subscriptions[queue] = [] as SubscriptionCallback[]
  }
  // Guarded against duplicates so a reconnect cannot register the same callback
  // twice and start delivering each message to it more than once.
  if (!subscriptions[queue].includes(callback)) {
    subscriptions[queue].push(callback)
  }

  const channel = await getChannel()

  // Awaited so this resolves only once the broker has the consumer, as before.
  await ensureConsumer(queue, callback, channel).consumerTag

  // Awaits the cancel rather than firing and forgetting it: callers that stop a
  // consumer in order to quiesce before doing something else (see
  // EventRouter.stopTaskErrors) need "stopped" to actually mean stopped by the
  // time this resolves. Note that cancelling halts *new* deliveries — messages
  // already handed to the client may still be in their callback afterwards.
  return async () => {
    // Deregister before cancelling. A reconnect re-subscribes whatever is in
    // `subscriptions`, so leaving the callback there while awaiting the cancel
    // gives a reconnect landing mid-cancel the chance to resurrect the consumer.
    subscriptions[queue] =
      subscriptions[queue]?.filter((c) => c !== callback) ?? []

    // Looked up now rather than captured above, so this cancels whichever
    // consumer is live — including one created by a reconnect after this handle
    // was handed out.
    const active = activeConsumers[queue]?.get(callback)
    activeConsumers[queue]?.delete(callback)
    if (!active) {
      return
    }

    try {
      await active.channel.cancel(await active.consumerTag)
    } catch (error) {
      // A cancel against an already-closed channel is moot: that consumer is
      // gone either way, which is what the caller wanted.
      logger.warn('Failed to cancel consumer on %s: %s', queue, error)
    }
  }
}

// Typed to the known `Queue` union rather than `string`: checkQueue against a
// non-existent queue returns a 404 that tears down the shared channel (breaking
// every concurrent publish/consume until keepAlive rebuilds it), so a typo'd
// queue name must fail at compile time, not at runtime.
const getMessageCount = async (queue: Queue): Promise<number> => {
  const channel = await getChannel()
  const result = await channel.checkQueue(queue)
  return result.messageCount
}

const close = async () => {
  const channel = await channelPromise
  channelPromise = null
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  for (const queue of queues) {
    subscriptions[queue] = []
    activeConsumers[queue]?.clear()
  }

  if (keepAliveInterval) {
    clearInterval(keepAliveInterval)
  }
  await channel?.close()
}

export const Rabbit = {
  getChannel,
  publish,
  subscribe,
  getMessageCount,
  close,
}
