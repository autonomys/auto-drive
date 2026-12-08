import { SiweErrorType, SiweMessage } from 'siwe'
import {
  ENROLLMENT_STATEMENT,
  MAINNET_CHAIN_ID,
  parseNonce,
} from '../services/authManager/providers/web3.js'
import {
  EnrollmentProofError,
  EnrollmentProofRefusalReason,
} from '../errors/organizations.js'

// An EIP-4361 message signed by the address being enrolled, with
// `personal_sign`. Signing is off-chain, so the key needs no funds.
export type EnrollmentProof = {
  message: string
  signature: string
}

const originOf = (uri: string): string | null => {
  try {
    return new URL(uri).origin
  } catch {
    return null
  }
}

/**
 * Checks the proof for the entry at `index`, without marking its nonce used:
 * the enrolment does that in its transaction. Uses only the proof, the
 * address and the organisation's partner origins. The signature is checked
 * locally, so it must be an account's own (no contract wallets).
 */
export const verifyEnrollmentProof = async ({
  proof,
  address,
  partnerOrigins,
  index,
}: {
  proof: EnrollmentProof | null | undefined
  // EIP-55
  address: string
  partnerOrigins: string[]
  index: number
}): Promise<{ nonce: string; expiresAt: Date }> => {
  const refuse = (reason: EnrollmentProofRefusalReason, message: string) =>
    new EnrollmentProofError(reason, index, message)

  if (!proof) {
    throw refuse(
      'enrollment_proof_missing',
      'An enrolment proof from the address is required',
    )
  }

  let message: SiweMessage
  try {
    message = new SiweMessage(proof.message)
  } catch {
    throw refuse(
      'enrollment_proof_invalid',
      'The enrolment proof is not an EIP-4361 message',
    )
  }
  if (message.statement !== ENROLLMENT_STATEMENT) {
    throw refuse(
      'enrollment_proof_invalid',
      `The statement of the enrolment proof must be "${ENROLLMENT_STATEMENT}"`,
    )
  }
  if (message.chainId !== MAINNET_CHAIN_ID) {
    throw refuse(
      'enrollment_proof_invalid',
      `The chain ID of the enrolment proof must be ${MAINNET_CHAIN_ID}`,
    )
  }
  if (message.address !== address) {
    throw refuse(
      'enrollment_proof_invalid',
      'The enrolment proof is for another address',
    )
  }

  const origin = originOf(message.uri)
  if (
    !origin ||
    !partnerOrigins.includes(origin) ||
    message.domain !== new URL(origin).host
  ) {
    throw refuse(
      'enrollment_proof_origin_mismatch',
      'The uri of the enrolment proof must be a partner origin of the ' +
        'organization, and its domain the host of that origin',
    )
  }

  const { success, error } = await message.verify(
    { signature: proof.signature },
    { suppressExceptions: true },
  )
  if (!success) {
    throw error?.type === SiweErrorType.EXPIRED_MESSAGE
      ? refuse('enrollment_proof_expired', 'The enrolment proof has expired')
      : refuse(
          'enrollment_proof_invalid',
          'The signature of the enrolment proof is not from the address',
        )
  }

  const expiresAt = parseNonce(message.nonce)
  if (!expiresAt) {
    throw refuse(
      'enrollment_proof_expired',
      'The nonce of the enrolment proof is unknown or expired',
    )
  }
  return { nonce: message.nonce, expiresAt }
}
