import { Task } from '../tasks.js'
import { createHandlerWithRetries } from '../utils.js'
import { createLogger } from '../../drivers/logger.js'
import { paymentManager } from '../../services/paymentManager/index.js'

const logger = createLogger('eventRouter:processor:payment')

export const paymentErrorPublishedQueue = 'payment-errors'

export const processPaymentTask = createHandlerWithRetries(
  async ({ id, params }: Task) => {
    if (id === 'watch-intent-tx') {
      return paymentManager.watchTransaction(
        params.txHash,
        params.paymentMethod,
      )
    } else {
      logger.error(
        'Received task %s but no handler found (processors/payment.ts)',
        id,
      )
      throw new Error(`Received task ${id} but no handler found.`)
    }
  },
  {
    errorPublishQueue: paymentErrorPublishedQueue,
  },
)
