import { HttpError, InternalError } from '../../errors/index.js'
import { err, fromPromise, ok, Result, ResultAsync } from 'neverthrow'
import { createLogger } from '../../infrastructure/drivers/logger.js'

const logger = createLogger('utils:neverthrow')

const toHttpError =
  (errorMessage: string) =>
  (e: unknown): HttpError => {
    if (e instanceof HttpError) {
      return e
    }
    logger.error(e, errorMessage)
    return new InternalError(errorMessage)
  }

// A Result goes through handleInternalErrorResult: here its Err would be passed
// on as a success. `never` is the type of a promise that only rejects.
type RejectResult<T> = [T] extends [never]
  ? []
  : T extends Result<unknown, unknown>
    ? [useHandleInternalErrorResult: never]
    : []

export const handleInternalError = <T>(
  result: Promise<T>,
  errorMessage: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  ..._rejectResult: RejectResult<T>
): ResultAsync<T, HttpError> => {
  return fromPromise(result, toHttpError(errorMessage))
}

export const handleInternalErrorResult = <T, E>(
  result: Promise<Result<T, E>>,
  errorMessage: string,
): ResultAsync<T, HttpError | E> => {
  return fromPromise(result, toHttpError(errorMessage)).andThen((e) => {
    if (e.isErr()) {
      return err(e.error)
    }
    return ok(e.value)
  })
}
