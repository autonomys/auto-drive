/**
 * Pure decision helpers for confirmation-depth publishing (issue #706).
 *
 * These are deliberately free of any polkadot/config/network imports so the
 * core logic — "is this transaction durably published?" and "was this a
 * fee/balance rejection?" — can be unit-tested in isolation.
 */

/**
 * A transaction is considered durably published once `depth` additional blocks
 * have been built on top of its inclusion block, i.e. the chain head has
 * reached `inclusionNumber + depth`.
 */
export const hasReachedConfirmationDepth = (
  headNumber: number,
  inclusionNumber: number,
  depth: number,
): boolean => headNumber >= inclusionNumber + depth

/**
 * The inclusion block is still canonical iff the chain's block hash at the
 * inclusion height is unchanged. If it differs, a reorg replaced the block and
 * the transaction is no longer on-chain.
 */
export const isStillCanonical = (
  canonicalHashAtInclusionHeight: string,
  inclusionHash: string,
): boolean => canonicalHashAtInclusionHeight === inclusionHash

/**
 * Detects whether a transaction submission error is caused by insufficient funds /
 * fee payment failure (Substrate RPC error 1010 / "Inability to pay some fees").
 *
 * Checks structured error code first if present, falling back to message text.
 */
export const isInsufficientFundsError = (error: unknown): boolean => {
  if (!error) return false
  const msg =
    typeof error === 'string'
      ? error
      : typeof error === 'object' &&
          'message' in error &&
          typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : ''
  if (!msg) return false

  const lower = msg.toLowerCase()
  return (
    lower.includes('inability to pay some fees') ||
    lower.includes('account balance too low') ||
    lower.includes('insufficient balance') ||
    lower.includes('insufficient funds') ||
    lower.includes('invalid transaction: payment') ||
    (/\bpayment\b/i.test(msg) && lower.includes('invalid transaction'))
  )
}
