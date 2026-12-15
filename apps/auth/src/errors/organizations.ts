export class OrganizationError extends Error {
  readonly httpStatus: number

  constructor(message: string, httpStatus: number) {
    super(message)
    this.name = this.constructor.name
    this.httpStatus = httpStatus
  }
}

export class OrganizationValidationError extends OrganizationError {
  constructor(message: string) {
    super(message, 400)
  }
}

export class OrganizationNotFoundError extends OrganizationError {
  constructor(message: string) {
    super(message, 404)
  }
}

export class OrganizationConflictError extends OrganizationError {
  constructor(message: string) {
    super(message, 409)
  }
}

export type EnrollmentProofRefusalReason =
  | 'enrollment_proof_missing'
  | 'enrollment_proof_invalid'
  | 'enrollment_proof_expired'
  | 'enrollment_proof_origin_mismatch'

/**
 * An enrolment refused for one entry's proof. It names the entry and why, so
 * the partner can fix or drop it and send the batch again. Proofs are checked
 * with nothing about other users, so this tells nothing about whether an
 * address has an Auto Drive user.
 */
export class EnrollmentProofError extends OrganizationValidationError {
  constructor(
    readonly reason: EnrollmentProofRefusalReason,
    readonly index: number,
    message: string,
  ) {
    super(message)
  }
}
