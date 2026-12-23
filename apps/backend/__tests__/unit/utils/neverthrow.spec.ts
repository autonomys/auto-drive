import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import express from 'express'
import { AddressInfo } from 'net'
import { err, ok } from 'neverthrow'

const loggedErrors = jest.fn()
jest.unstable_mockModule(
  '../../../src/infrastructure/drivers/logger.js',
  () => ({
    createLogger: () => ({
      error: loggedErrors,
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      trace: jest.fn(),
    }),
  }),
)

const { BadRequestError, InternalError, PaymentRequiredError, handleError } =
  await import('../../../src/errors/index.js')
const { handleInternalError, handleInternalErrorResult } = await import(
  '../../../src/shared/utils/neverthrow.js'
)

beforeEach(() => {
  loggedErrors.mockClear()
})

describe('handleInternalError', () => {
  it('passes a thrown HttpError through unchanged', async () => {
    const thrown = new PaymentRequiredError('Insufficient credits')

    const result = await handleInternalError(
      Promise.reject(thrown),
      'Failed to complete upload',
    )

    expect(result._unsafeUnwrapErr()).toBe(thrown)
    expect(loggedErrors).not.toHaveBeenCalled()
  })

  it('wraps any other throw in an InternalError with only the label, and logs the cause', async () => {
    const cause = new Error('connection reset')
    const result = await handleInternalError(
      Promise.reject(cause),
      'Failed to complete upload',
    )

    const error = result._unsafeUnwrapErr()
    expect(error).toBeInstanceOf(InternalError)
    expect(error.message).toBe('Failed to complete upload')
    expect(loggedErrors).toHaveBeenCalledWith(
      cause,
      'Failed to complete upload',
    )
  })

  it('does not compile for a Result, which handleInternalErrorResult takes', () => {
    // @ts-expect-error the Err of a Result would be passed on as a success
    void handleInternalError(Promise.resolve(ok('value')), 'message')
  })
})

describe('handleInternalErrorResult', () => {
  it('passes a thrown HttpError through unchanged', async () => {
    const thrown = new BadRequestError('Bad part')

    const result = await handleInternalErrorResult(
      Promise.reject(thrown),
      'Failed to get stats',
    )

    expect(result._unsafeUnwrapErr()).toBe(thrown)
  })

  it('still returns the Err of a resolved Result', async () => {
    const returned = new BadRequestError('Bad input')

    const result = await handleInternalErrorResult(
      Promise.resolve(err(returned)),
      'Failed to get stats',
    )

    expect(result._unsafeUnwrapErr()).toBe(returned)
  })

  it('wraps any other throw in an InternalError with only the label, and logs the cause', async () => {
    const result = await handleInternalErrorResult(
      Promise.reject('boom'),
      'Failed to get stats',
    )

    const error = result._unsafeUnwrapErr()
    expect(error).toBeInstanceOf(InternalError)
    expect(error).toHaveProperty('message', 'Failed to get stats')
    expect(loggedErrors).toHaveBeenCalledWith('boom', 'Failed to get stats')
  })
})

it('answers an unexpected error with the label alone', async () => {
  const app = express()
  app.get('/', async (_req, res) => {
    const result = await handleInternalError(
      Promise.reject(new Error('relation "secret_table" does not exist')),
      'Failed to get stats',
    )
    if (result.isErr()) handleError(result.error, res)
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))

  try {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    )
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Failed to get stats' })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
