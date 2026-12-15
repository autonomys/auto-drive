import { randomBytes } from 'crypto'
import { SiweMessage } from 'siwe'
import {
  ENROLLMENT_STATEMENT,
  Web3Auth,
} from '../../src/services/authManager/providers/web3.js'
import { PartnerOriginsUseCases } from '../../src/useCases/index.js'
import { EnrollmentProof } from '../../src/useCases/enrollmentProof.js'

// Gives the organisation a partner origin of its own, which its enrolment
// proofs name.
export const addPartnerOrigin = async (organizationId: string) => {
  const origin = `https://enrol-${randomBytes(6).toString('hex')}.partner.example`
  await PartnerOriginsUseCases.addOrigin({
    organizationId,
    origin,
    actor: 'test',
  })
  return origin
}

// Signs an enrolment proof as a partner's app does, with a fresh nonce.
export const signEnrollmentProof = async (
  wallet: { address: string; signMessage: (message: string) => Promise<string> },
  origin: string,
  overrides: Partial<SiweMessage> = {},
): Promise<EnrollmentProof> => {
  const message = new SiweMessage({
    address: wallet.address,
    chainId: 870,
    domain: new URL(origin).host,
    statement: ENROLLMENT_STATEMENT,
    uri: origin,
    version: '1',
    nonce: Web3Auth.createNonce().nonce,
    issuedAt: new Date().toISOString(),
    ...overrides,
  }).prepareMessage()
  return { message, signature: await wallet.signMessage(message) }
}
