import type {
  SubmittableExtrinsic,
  SubmittableResultValue,
} from '@polkadot/api/types'
import type { KeyringPair } from '@polkadot/keyring/types'
import {
  ApiPromise,
  cryptoWaitReady,
} from '../../../../shared/utils/polkadot.js'
import { createConnection } from '../../../drivers/substrate.js'
import { Transaction, TransactionResult } from '@auto-drive/models'
import { createLogger } from '../../../drivers/logger.js'
import { createAccountManager, NoFundedSignerError } from './accounts.js'
import {
  hasReachedConfirmationDepth,
  isInsufficientFundsError,
  isStillCanonical,
} from './confirmation.js'
import pLimit from 'p-limit'
import { config } from '../../../../config.js'

const logger = createLogger('upload:transactionManager')

// `included` is set when the extrinsic reached a block at some point, so its
// nonce can be spent even though the transaction did not succeed
export type SubmissionResult = TransactionResult & { included?: boolean }

/**
 * Submits a transaction and resolves only once it is durably published.
 *
 * Autonomys uses Nakamoto-style (probabilistic) consensus, so a transaction
 * that reaches `isInBlock` can still be dropped by a chain reorg. Recording
 * such a transaction as published produced the "phantom nodes" in issue #706.
 *
 * To avoid that, once a transaction is included we wait until
 * `config.chain.confirmationDepth` further blocks have been built on top of it
 * and then verify the inclusion block is still canonical (its hash at that
 * height is unchanged). Only then do we resolve `success: true`. If the block
 * was reorged out, we resolve `success: false` so the node re-enters the
 * publishing pipeline instead of being silently lost.
 */
// Exported for unit testing of the confirmation watch (subscription + poll
// fallback) against a mocked polkadot api; not part of the module's public API.
export const submitTransaction = (
  api: ApiPromise,
  keyPair: KeyringPair,
  transaction: SubmittableExtrinsic<'promise'>,
  nonce: number,
  signal?: AbortSignal,
): Promise<SubmissionResult> => {
  return new Promise((resolve, reject) => {
    const txHash = transaction.hash.toString()
    // Diagnostic: record the confirmation contract we are about to enforce for
    // this transaction. `confirmationDepth` is the number of blocks that must
    // build on top of the inclusion block before we treat it as published, and
    // `transactionTimeoutMs` is the backstop that fails the tx if that never
    // happens. Logged per-tx so a per-block trace can be read against the exact
    // target values in effect (they are env-driven and can differ per deploy).
    logger.debug(
      'Tx %s (nonce %d) submitted — expecting confirmationDepth=%d block(s), timeout=%dms',
      txHash,
      nonce,
      config.chain.confirmationDepth,
      config.chain.transactionTimeoutMs,
    )
    let extrinsicUnsub: (() => void) | undefined
    let headsUnsub: (() => void) | undefined
    let isResolved = false
    let included = false
    // The block the transaction is currently included in. A reorg can retract
    // the first inclusion block and re-include the extrinsic in a different
    // block, which surfaces as a fresh `isInBlock` event — so this is updated on
    // every inclusion, and confirmation is always evaluated against the latest
    // block rather than a stale one.
    let inclusionHash: string | undefined
    let inclusionNumber: number | undefined
    // Ensures only a single new-heads subscription is opened across (re)inclusions.
    let headsSubscribed = false
    // Monotonic counter incremented synchronously on every `isInBlock` event, in
    // the order `signAndSend` delivers them. The `isInBlock` handler is async and
    // is invoked without being awaited, so concurrent `getBlock` lookups for
    // different inclusion blocks can resolve out of order. This sequence lets a
    // resolving lookup detect that a newer inclusion event has since arrived and
    // skip overwriting the (newer) confirmation target with a stale one.
    let inclusionSeq = 0
    // Guards against re-entrant confirmation checks while the async canonical
    // hash lookup is in flight.
    let confirmationChecking = false

    let timeoutHandle: ReturnType<typeof setTimeout>
    // Interval handle for the confirmation poll fallback (startConfirmationPoll);
    // cleared in cleanup() alongside the subscriptions.
    let pollHandle: ReturnType<typeof setInterval> | undefined

    const cleanup = () => {
      clearTimeout(timeoutHandle)
      if (pollHandle) {
        clearInterval(pollHandle)
        pollHandle = undefined
      }
      // Remove the API error listener to prevent accumulation
      api.off('error', onApiError)
      // Stop listening for the task-timeout abort so a settled transaction's
      // listener doesn't linger on the (long-lived) task signal.
      signal?.removeEventListener('abort', onAbort)
      if (extrinsicUnsub) {
        extrinsicUnsub()
      }
      if (headsUnsub) {
        headsUnsub()
      }
    }

    const resolveOnce = (result: TransactionResult) => {
      if (isResolved) return
      isResolved = true
      cleanup()
      // Terminal line for this tx's confirmation trace: whichever branch we
      // settled on (InBlock success, Reorged, Timeout, ConfirmationError, …).
      // A tx stuck in "publishing" is precisely one that never emits this line.
      logger.debug(
        'Tx %s settled: success=%s status=%s%s',
        txHash,
        result.success,
        result.status,
        result.blockNumber !== undefined ? ` block=#${result.blockNumber}` : '',
      )
      resolve({ ...result, included })
    }

    const rejectOnce = (error: Error) => {
      if (isResolved) return
      isResolved = true
      cleanup()
      reject(error)
    }

    // The publish task's overall timeout (config.publishing.taskTimeoutMs) aborts
    // this signal when it fires. Settle as a failure so the account is resynced
    // and — the reason for honoring the signal — cleanup() tears down the
    // signAndSend / new-heads subscriptions. Without this the confirmation watch
    // keeps running after the task has already been retried, and the orphaned
    // watches multiply across retries.
    const onAbort = () => {
      logger.warn(
        'Transaction aborted before confirmation (task timeout). Tx hash: %s',
        txHash,
      )
      resolveOnce({
        success: false,
        txHash,
        status: 'Aborted',
        error: 'Publishing task aborted before confirmation',
      })
    }

    // (Re)start the timeout clock. The inclusion phase and the confirmation
    // phase each get their own full `transactionTimeoutMs` budget: the clock is
    // armed at submission and re-armed once the transaction reaches a block, so
    // a transaction that is merely included late (mempool congestion) is not
    // marked Timeout while it is on-chain and still accumulating confirmations.
    const armTimeout = () => {
      clearTimeout(timeoutHandle)
      timeoutHandle = setTimeout(() => {
        // A timeout is transient (congestion / not yet confirmed). Resolve as a
        // failure with a distinct status so the caller resyncs the account's
        // nonce.
        logger.error(`Transaction timed out. Tx hash: ${txHash}`)
        resolveOnce({
          success: false,
          txHash,
          status: 'Timeout',
          error: 'Transaction confirmation timeout',
        })
      }, config.chain.transactionTimeoutMs)
    }

    armTimeout()

    const onApiError = (error: Error) => {
      rejectOnce(error)
    }

    api.once('error', onApiError)

    // If the task was aborted before this transaction's turn in the pLimit queue
    // came up, settle immediately without opening any subscription. Otherwise
    // listen for an abort while in flight (cleanup removes the listener).
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    /**
     * Runs the confirmation/canonical decision for a single observed head
     * height. Invoked from both the new-heads subscription (the low-latency
     * primary path) and the poll fallback (the liveness backstop), so the
     * decision lives in one place. `confirmationChecking` serialises the two, so
     * a subscription head and a poll tick can never run the canonical lookup
     * concurrently. `source` is logged so the trace shows which path is driving
     * progress: if the `head-sub` lines stop while `poll` lines keep advancing,
     * the subscription has gone silent and the fallback is carrying the tx.
     */
    const runConfirmationCheck = async (
      headNumber: number,
      source: 'head-sub' | 'poll',
    ) => {
      if (isResolved || confirmationChecking) return
      // Snapshot the current inclusion target; it can change under us if a
      // reorg re-includes the extrinsic in a new block mid-flight.
      const targetHash = inclusionHash
      const targetNumber = inclusionNumber
      if (targetHash === undefined || targetNumber === undefined) return

      // Block-by-block confirmation trace. For every observed head while this tx
      // is awaiting confirmation we log: the current head height, the block the
      // tx is currently considered included in, how many confirmations have
      // accumulated vs. how many are required, and how many blocks are still
      // outstanding. If `remaining` fails to trend toward 0 — e.g. it stays
      // pinned near `confirmationDepth` while `head` keeps climbing — the
      // inclusion target is moving in lockstep with the head (repeated
      // re-inclusion; see the RE-INCLUDED log) and the tx will never confirm. If
      // the `head-sub` source stops advancing while the `poll` source keeps
      // going, the subscription stalled and the poll is covering for it. Either
      // pattern explains a tx stuck in "publishing".
      const requiredHeadNumber = targetNumber + config.chain.confirmationDepth
      const confirmations = headNumber - targetNumber
      logger.debug(
        'Tx %s confirmation trace [%s]: head #%d | inclusion #%d (%s) | %d/%d confirmations | need head >= #%d | %d block(s) remaining',
        txHash,
        source,
        headNumber,
        targetNumber,
        targetHash,
        confirmations < 0 ? 0 : confirmations,
        config.chain.confirmationDepth,
        requiredHeadNumber,
        Math.max(0, requiredHeadNumber - headNumber),
      )

      if (
        !hasReachedConfirmationDepth(
          headNumber,
          targetNumber,
          config.chain.confirmationDepth,
        )
      )
        return

      confirmationChecking = true
      try {
        // The block is now buried deep enough. Verify the inclusion block is
        // still the canonical block at its height — if a reorg replaced it, our
        // transaction is no longer on-chain.
        const canonicalHash = (
          await api.rpc.chain.getBlockHash(targetNumber)
        ).toString()

        // If the inclusion target changed during the async lookup (the extrinsic
        // was re-included elsewhere), defer to the next head rather than judging
        // against a stale target.
        if (inclusionHash !== targetHash || inclusionNumber !== targetNumber) {
          return
        }

        // Confirmation depth reached: this is the actual publish/drop decision.
        // Log the comparison that drives it — the hash we recorded at inclusion
        // vs. the hash the chain now reports as canonical at that same height. A
        // mismatch here (rather than a never-reached depth) means the block was
        // reorged out from under a confirmed tx.
        logger.debug(
          'Tx %s reached confirmation depth at head #%d [%s] — canonical check @ height #%d: expected(inclusion)=%s canonical(chain)=%s => %s',
          txHash,
          headNumber,
          source,
          targetNumber,
          targetHash,
          canonicalHash,
          isStillCanonical(canonicalHash, targetHash)
            ? 'MATCH → publishing'
            : 'MISMATCH → reorged/dropping',
        )

        if (isStillCanonical(canonicalHash, targetHash)) {
          resolveOnce({
            success: true,
            txHash,
            blockHash: targetHash,
            blockNumber: targetNumber,
            status: 'InBlock',
          })
        } else {
          logger.warn(
            'Tx %s reorged out: inclusion block %d (%s) replaced by %s',
            txHash,
            targetNumber,
            targetHash,
            canonicalHash,
          )
          resolveOnce({
            success: false,
            txHash,
            status: 'Reorged',
            error: 'Inclusion block reorged out before confirmation',
          })
        }
      } catch (error) {
        // A transient RPC failure during the canonical-hash lookup must not
        // surface as an unhandled rejection. Log and let the next observed head
        // re-trigger the check; the overall timeout is the backstop.
        logger.warn(
          error as Error,
          'Confirmation check failed for tx %s; retrying on next head',
          txHash,
        )
      } finally {
        confirmationChecking = false
      }
    }

    /**
     * Liveness backstop for the confirmation watch (idempotent). The new-heads
     * subscription below is the primary signal, but a WebSocket reconnect can
     * leave that subscription silently dead: the socket comes back — so one-shot
     * RPC calls like getHeader/getBlockHash work again — while the subscription
     * never re-delivers, so `head >= inclusion + depth` is never observed. The
     * tx then hangs until the timeout, is retried with the same nonce,
     * re-included, and stalls again (the "stuck in publishing" incident).
     * Polling the head on an interval and running the same check makes
     * confirmation progress even when the subscription has stopped delivering;
     * getHeader() is a fresh request each tick, unaffected by a dead
     * subscription.
     */
    const startConfirmationPoll = () => {
      if (pollHandle) return
      pollHandle = setInterval(() => {
        if (isResolved) return
        api.rpc.chain
          .getHeader()
          .then((header) =>
            runConfirmationCheck(header.number.toNumber(), 'poll'),
          )
          .catch((error) => {
            // Transient RPC failure (e.g. mid-reconnect); the next tick retries
            // and transactionTimeoutMs is the ultimate backstop.
            logger.debug(
              'Tx %s confirmation poll head fetch failed: %s',
              txHash,
              (error as Error).message,
            )
          })
      }, config.chain.confirmationPollIntervalMs)
    }

    /**
     * Opens the confirmation watch (idempotent across re-inclusions): a
     * new-heads subscription for low latency plus a poll fallback for liveness.
     * Both run the same check against the *current* inclusion target (read live,
     * so a reorg that re-includes the extrinsic elsewhere is followed rather
     * than mistaken for a drop) and resolve once `confirmationDepth` blocks have
     * built on top and the inclusion block is still canonical.
     */
    const ensureConfirmationWatch = async () => {
      // The promise may already have settled (e.g. the timeout fired) while the
      // preceding getBlock lookup was in flight. If so, cleanup() has already
      // run, so subscribing here would leak a subscription that nothing tears
      // down. Bail out instead.
      if (isResolved || headsSubscribed) return
      headsSubscribed = true
      logger.debug(
        'Tx %s: confirmation watch open — new-heads subscription + %dms poll fallback, waiting for head to reach inclusion + %d',
        txHash,
        config.chain.confirmationPollIntervalMs,
        config.chain.confirmationDepth,
      )

      // Start the liveness backstop first, so confirmation still progresses even
      // if the subscription below fails to open or later goes silent.
      startConfirmationPoll()

      try {
        const unsub = await api.rpc.chain.subscribeNewHeads(async (header) => {
          await runConfirmationCheck(header.number.toNumber(), 'head-sub')
        })

        headsUnsub = unsub
        // The promise may have settled during the subscribe await; if so,
        // cleanup() already ran without this handle, so tear it down now.
        if (isResolved) {
          unsub()
          headsUnsub = undefined
        }
      } catch (error) {
        // The subscription failed to open, but the poll fallback is already
        // running and will drive confirmation to completion, so this is no
        // longer fatal. Previously this resolved ConfirmationError, which
        // resynced the nonce and triggered a same-nonce retry — a step in the
        // loop that fed the incident. Log and rely on the poll;
        // transactionTimeoutMs remains the ultimate backstop.
        logger.warn(
          error as Error,
          'Tx %s: subscribeNewHeads failed to open; relying on confirmation poll fallback',
          txHash,
        )
      }
    }

    transaction
      .signAndSend(
        keyPair,
        {
          nonce,
          // Immortal, so the signature commits to the genesis hash rather
          // than a recent block that a reorg could orphan
          era: 0,
        },
        async (result: SubmittableResultValue) => {
          const { status, dispatchError } = result

          logger.debug('Current status: %s, Tx hash: %s', status.type, txHash)

          if (status.isInBlock) {
            included = true
            // Inclusion reached (possibly a re-inclusion after a reorg): give
            // the confirmation phase its own full timeout budget, independent of
            // however long inclusion took.
            armTimeout()

            if (dispatchError) {
              let errorMessage
              if (dispatchError.isModule) {
                const decoded = api.registry.findMetaError(
                  dispatchError.asModule,
                )
                errorMessage = `${decoded.section}.${decoded.name}: ${decoded.docs}`
              } else {
                errorMessage = dispatchError.toString()
              }
              resolveOnce({
                success: false,
                txHash,
                status: status.type,
                error: errorMessage,
              })
              return
            }

            // Claim this event's place in the inclusion order synchronously,
            // before the async getBlock lookup, so ordering reflects the order
            // `signAndSend` delivered the events rather than the order their
            // lookups happen to resolve.
            const mySeq = ++inclusionSeq

            try {
              // Re-target confirmation at the latest inclusion block. If a reorg
              // re-included the extrinsic elsewhere, this points the canonical
              // check at the new block instead of the retracted one.
              const newInclusionHash = status.asInBlock.toString()
              const { block } = await api.rpc.chain.getBlock(newInclusionHash)
              // A newer `isInBlock` event arrived while this lookup was in
              // flight. Its target is more recent, so don't let this stale
              // lookup clobber it (lookups can resolve out of order).
              if (mySeq !== inclusionSeq) {
                return
              }
              const previousInclusionNumber = inclusionNumber
              const previousInclusionHash = inclusionHash
              inclusionHash = newInclusionHash
              inclusionNumber = block.header.number.toNumber()

              // Re-inclusion detector. A second (or nth) `isInBlock` at a
              // *different* block means the previous inclusion block was
              // retracted and the extrinsic re-included elsewhere. Two things
              // happen on every re-inclusion, and both push confirmation away:
              //   1. the confirmation target becomes inclusionNumber + depth,
              //      so it advances with each re-inclusion;
              //   2. armTimeout() (above, on isInBlock) resets the timeout.
              // If re-inclusions keep arriving faster than the chain can bury
              // the tx by `depth` blocks, the target chases the head forever and
              // the timeout never fires — the tx neither confirms nor fails, and
              // its object is stuck in "publishing". This log makes that visible.
              //
              // Gate on the inclusion *hash* actually changing: a repeated
              // isInBlock for the same block is not a re-inclusion (nothing
              // moved), and comparing hashes rather than numbers also catches a
              // re-inclusion into a different fork at the same height.
              if (
                previousInclusionHash !== undefined &&
                newInclusionHash !== previousInclusionHash
              ) {
                logger.debug(
                  'Tx %s RE-INCLUDED: inclusion moved #%d (%s) → #%d (%s) [seq %d]. Confirmation target advanced to head #%d (=%d+%d); timeout re-armed to %dms.',
                  txHash,
                  previousInclusionNumber,
                  previousInclusionHash,
                  inclusionNumber,
                  inclusionHash,
                  mySeq,
                  inclusionNumber + config.chain.confirmationDepth,
                  inclusionNumber,
                  config.chain.confirmationDepth,
                  config.chain.transactionTimeoutMs,
                )
              }

              logger.info(
                'Tx %s in block %d (%s) — awaiting %d confirmations',
                txHash,
                inclusionNumber,
                inclusionHash,
                config.chain.confirmationDepth,
              )
              await ensureConfirmationWatch()
            } catch (error) {
              // A newer inclusion event superseded this one while its lookup was
              // in flight; let that newer event drive confirmation rather than
              // failing the whole transaction on this stale lookup's error.
              if (mySeq !== inclusionSeq) {
                return
              }
              // The transaction is already in a block (nonce consumed on-chain),
              // so a failed lookup here is transient: settle with a status that
              // resyncs the account, and let the node re-enter publishing
              // rather than hang until the overall timeout.
              resolveOnce({
                success: false,
                txHash,
                status: 'ConfirmationError',
                error: (error as Error).message,
              })
            }
          } else if (status.isInvalid) {
            // The node only reports Invalid for a transaction it had already
            // accepted, so the key and nonce were good at submission. Its pool
            // rejected it later: another transaction used its nonce, the
            // wallet can no longer pay the fee, or an earlier transaction of
            // the wallet was rejected.
            resolveOnce({
              success: false,
              txHash,
              status: 'Invalid',
              error: 'Transaction invalid',
            })
          } else if (status.isUsurped) {
            // Usurped = replaced by another transaction at the same nonce.
            // Transient; resolve as a failure with a distinct status so the
            // caller resyncs the nonce.
            resolveOnce({
              success: false,
              txHash,
              status: 'Usurped',
              error: 'Transaction usurped',
            })
          } else if (status.isDropped) {
            resolveOnce({
              success: false,
              txHash,
              status: 'Dropped',
              error: 'Transaction dropped from the pool',
            })
          }
        },
      )
      .then((unsub) => {
        extrinsicUnsub = unsub
        // If we already resolved before signAndSend handed us the unsub
        // handle, tear it down immediately to avoid a leaked subscription.
        if (isResolved) {
          unsub()
        }
      })
      .catch((error) => {
        logger.error(error as Error, 'Error submitting transaction')
        rejectOnce(error)
      })
  })
}

const CAPACITY_SUMMARY_INTERVAL_MS = 60_000

// Nearest-rank percentile of an ascending array
const percentile = (sorted: number[], p: number) =>
  sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]

const PACING_FALLBACK_MS = 30_000

type PacedPlace = {
  // Takes the place in the current round, just before submitting
  use: () => void
  // Gives the place up without submitting
  forgo: () => void
  // For a resubmission after the node refused this one: the same place while
  // its round is current, otherwise a new one, or undefined if aborted
  renew: (signal?: AbortSignal) => Promise<PacedPlace | undefined>
}

// Lets at most `perHead` submissions through per new head, or per
// PACING_FALLBACK_MS when no new head is seen. The allowance is reset, not
// accumulated, so a burst after an idle spell is spread out too.
const createSubmissionPacer = (perHead: number) => {
  let allowance = perHead
  let round = 0
  let highestHead: number | undefined
  // A submission is let through before it registers a nonce, and registering
  // can wait behind nonce resyncs past the end of its round. Those still
  // registering from earlier rounds each take a place in the current round
  // when they finish, so that many places are kept back from new submissions.
  // Nothing then waits here holding a nonce, and nonces are submitted in the
  // order they were registered.
  let carriedOver = 0
  let registeringThisRound = 0
  const waiters: Array<() => void> = []
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined

  const place = (admittedIn: number): PacedPlace => {
    let sentIn: number | undefined
    const isCarriedOver = () => admittedIn !== round
    return {
      use: () => {
        if (isCarriedOver()) {
          carriedOver--
          allowance--
        } else {
          registeringThisRound--
        }
        sentIn = round
      },
      forgo: () => {
        if (isCarriedOver()) {
          carriedOver--
          admitWaiters()
        } else {
          registeringThisRound--
        }
      },
      renew: (signal) => {
        if (sentIn !== round) return acquire(signal)
        registeringThisRound++
        return Promise.resolve(place(round))
      },
    }
  }

  const admitWaiters = () => {
    while (allowance > carriedOver && waiters.length > 0) {
      allowance--
      registeringThisRound++
      waiters.shift()!()
    }
  }

  const refill = () => {
    round++
    allowance = perHead
    carriedOver += registeringThisRound
    registeringThisRound = 0
    admitWaiters()
    clearTimeout(fallbackTimer)
    fallbackTimer = setTimeout(onFallback, PACING_FALLBACK_MS)
    fallbackTimer.unref()
  }

  const onFallback = () => {
    const before = waiters.length
    refill()
    if (before > 0) {
      logger.info(
        'No new chain head for %ds; released %d of %d paced submissions',
        PACING_FALLBACK_MS / 1000,
        before - waiters.length,
        before,
      )
    }
  }

  // A head subscription first sends the block that is already current, which
  // the starting allowance covers, and sends it again when it resubscribes
  const onHead = (headNumber: number) => {
    const isNewHead = highestHead !== undefined && headNumber > highestHead
    highestHead = Math.max(highestHead ?? headNumber, headNumber)
    if (isNewHead) refill()
  }

  // Before registering a nonce. Resolves undefined if the task is aborted
  // first, and an aborted task leaves the queue at once.
  const acquire = (signal?: AbortSignal): Promise<PacedPlace | undefined> => {
    if (signal?.aborted) return Promise.resolve(undefined)
    if (allowance > carriedOver) {
      allowance--
      registeringThisRound++
      return Promise.resolve(place(round))
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        const index = waiters.indexOf(admit)
        if (index !== -1) waiters.splice(index, 1)
        resolve(undefined)
      }
      const admit = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(place(round))
      }
      waiters.push(admit)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  refill()
  return { acquire, onHead, waiting: () => waiters.length }
}

export const createTransactionManager = (
  customApi?: ApiPromise,
  customAccountManager?: Awaited<ReturnType<typeof createAccountManager>>,
) => {
  let api: ApiPromise | undefined = customApi
  let accountManager:
    | Awaited<ReturnType<typeof createAccountManager>>
    | undefined = customAccountManager

  const pLimitted = pLimit(config.params.maxConcurrentUploads)
  const maxSubmissionsPerBlock = config.publishing.maxSubmissionsPerBlock
  let pacer: ReturnType<typeof createSubmissionPacer> | undefined

  // Publisher capacity at INFO, so throughput can be measured without DEBUG
  // tracing: how long each transaction held a pLimit slot (acquired until
  // released, including account recovery after a failure) and how many slots
  // are busy. Aborted transactions were cut short by the task timeout, so they
  // are counted but kept out of the percentiles. Silent while the publisher is
  // idle.
  let holdTimesMs: number[] = []
  let settledOk = 0
  let aborted = 0
  let summaryTimer: ReturnType<typeof setInterval> | undefined
  const logCapacitySummary = () => {
    const sorted = holdTimesMs.sort((a, b) => a - b)
    const ok = settledOk
    const abortedCount = aborted
    holdTimesMs = []
    settledOk = 0
    aborted = 0
    if (
      sorted.length === 0 &&
      abortedCount === 0 &&
      pLimitted.activeCount === 0
    )
      return

    const seconds = (ms: number | undefined) =>
      ms === undefined ? '-' : (ms / 1000).toFixed(1)
    logger.info(
      'Publisher capacity: %d tx settled (%d ok), %d aborted in %ds, slot hold p50=%ss p95=%ss | in-flight %d/%d%s, queued %d',
      sorted.length,
      ok,
      abortedCount,
      CAPACITY_SUMMARY_INTERVAL_MS / 1000,
      seconds(percentile(sorted, 50)),
      seconds(percentile(sorted, 95)),
      pLimitted.activeCount,
      config.params.maxConcurrentUploads,
      pacer ? ` (${pacer.waiting()} paced)` : '',
      pLimitted.pendingCount,
    )
  }

  const uniqueExecution = pLimit(1)
  const ensureInitialized = () =>
    uniqueExecution(async (): Promise<void> => {
      await cryptoWaitReady()
      api = api ?? customApi ?? (await createConnection())
      accountManager =
        accountManager ??
        customAccountManager ??
        (await createAccountManager(api))
      if (!summaryTimer) {
        summaryTimer = setInterval(
          logCapacitySummary,
          CAPACITY_SUMMARY_INTERVAL_MS,
        )
        summaryTimer.unref()
      }
      if (maxSubmissionsPerBlock > 0 && !pacer) {
        const activePacer = createSubmissionPacer(maxSubmissionsPerBlock)
        pacer = activePacer
        logger.info(
          'Publisher pacing on: at most %d new submissions per block',
          maxSubmissionsPerBlock,
        )
        const throughputFloor = Math.ceil(
          config.params.maxConcurrentUploads /
            (config.chain.confirmationDepth + 1),
        )
        if (maxSubmissionsPerBlock < throughputFloor) {
          logger.warn(
            'PUBLISH_MAX_SUBMISSIONS_PER_BLOCK=%d is below %d (MAX_CONCURRENT_UPLOADS / (CHAIN_CONFIRMATION_DEPTH + 1), rounded up), so pacing limits publisher throughput',
            maxSubmissionsPerBlock,
            throughputFloor,
          )
        }

        const headApi = api
        headApi.rpc.chain
          .subscribeNewHeads((header) =>
            activePacer.onHead(header.number.toNumber()),
          )
          .catch((error) => {
            logger.warn(
              error as Error,
              'Pacing head subscription failed to open; following heads by polling only',
            )
          })
        // The subscription can stop delivering after a reconnect, as the
        // confirmation watch also allows for
        const headPoll = setInterval(() => {
          headApi.rpc.chain
            .getHeader()
            .then((header) => activePacer.onHead(header.number.toNumber()))
            .catch((error) =>
              logger.debug(error as Error, 'Pacing head poll failed'),
            )
        }, config.chain.confirmationPollIntervalMs)
        headPoll.unref()
      }
    })

  const submit = async (
    transactions: Transaction[],
    signal?: AbortSignal,
  ): Promise<TransactionResult[]> => {
    await ensureInitialized()
    const activeApi = api!
    const activeAccountManager = accountManager!

    const maxAttempts = 3
    const abortedBeforeSubmission = (): TransactionResult => ({
      success: false,
      status: 'Aborted',
      error: 'Publishing task aborted before submission',
    })

    const executeTransaction = async (
      transaction: Transaction,
    ): Promise<TransactionResult> => {
      let paced = pacer ? await pacer.acquire(signal) : undefined
      if (signal?.aborted) {
        paced?.forgo()
        return abortedBeforeSubmission()
      }

      let registration: Awaited<
        ReturnType<typeof activeAccountManager.registerTransaction>
      >
      try {
        registration = await activeAccountManager.registerTransaction()
      } catch (error) {
        paced?.forgo()
        logger.error(
          error as Error,
          'Failed to register account for transaction submission',
        )
        return {
          success: false,
          error: (error as Error).message,
          status:
            error instanceof NoFundedSignerError ||
            isInsufficientFundsError(error)
              ? 'InsufficientFunds'
              : 'Failed',
        }
      }

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { account, nonce } = registration
        paced?.use()

        let result: SubmissionResult | undefined
        try {
          const trx = activeApi.tx[transaction.module][transaction.method](
            ...transaction.params,
          )
          result = await submitTransaction(
            activeApi,
            account,
            trx,
            nonce,
            signal,
          )
        } catch (error) {
          logger.error(error as Error, 'Transaction submission failed')
          if (isInsufficientFundsError(error)) {
            result = {
              success: false,
              error: (error as Error).message,
              status: 'InsufficientFunds',
            }
          } else {
            result = {
              success: false,
              error: (error as Error).message,
              status: 'Failed',
            }
          }
        } finally {
          await activeAccountManager.releaseNonce(
            account.address,
            nonce,
            result?.success
              ? 'confirmed'
              : result?.included
                ? 'included'
                : 'unused',
          )
        }

        if (result.status === 'InsufficientFunds') {
          // 1. Mark account unfunded (triggers cooldown and nonce resync)
          await activeAccountManager.markUnfunded(account.address)

          // 2. Reroute within the same batch to another eligible wallet
          if (attempt < maxAttempts) {
            if (paced) {
              paced = await paced.renew(signal)
              if (!paced) return abortedBeforeSubmission()
            }
            try {
              const next = await activeAccountManager.registerTransaction()
              logger.warn(
                'Rerouting transaction from unfunded account %s to %s (attempt %d/%d)',
                account.address,
                next.account.address,
                attempt + 1,
                maxAttempts,
              )
              registration = next
              continue
            } catch (rerouteError) {
              paced?.forgo()
              logger.error(
                rerouteError as Error,
                'Failed to register eligible account for rerouting transaction',
              )
            }
          }
        }

        if (!result.success && result.status !== 'InsufficientFunds') {
          try {
            await activeAccountManager.resyncAccount(account.address, nonce)
          } catch (recoveryError) {
            logger.error(
              recoveryError as Error,
              'Failed to recover account %s after transaction failure',
              account.address,
            )
          }
        }

        return result
      }

      throw new Error('Unexpected exit from transaction submission retry loop')
    }

    const promises = transactions.map((transaction) =>
      pLimitted(async () => {
        const slotAcquiredAt = Date.now()
        const result = await executeTransaction(transaction)

        // The slot is released when this callback returns, so the hold
        // is measured here, after any recovery above
        if (result.status === 'Aborted') {
          aborted++
        } else {
          holdTimesMs.push(Date.now() - slotAcquiredAt)
          if (result.success) settledOk++
        }

        return result
      }),
    )

    return Promise.all(promises)
  }

  return {
    submit,
  }
}
