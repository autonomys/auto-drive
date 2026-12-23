import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { v4 } from 'uuid'
import { config } from '../../src/config.js'
import { AuthManager } from '../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../utils/mocks.js'

describe('Looking up a user by public ID', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  const authAnswers = (status: number, body: unknown) => {
    const fetchMock = jest.fn<typeof fetch>(
      async () => new Response(JSON.stringify(body), { status }),
    )
    global.fetch = fetchMock
    return fetchMock
  }

  it('returns the user the auth service answers with', async () => {
    const user = createMockUser()
    const fetchMock = authAnswers(200, user)

    await expect(
      AuthManager.getUserFromPublicId(user.publicId!),
    ).resolves.toEqual(user)
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      `${config.authService.url}/users/${user.publicId}`,
    )
  })

  it('returns null for a public ID no user has', async () => {
    authAnswers(404, { error: 'User not found' })

    await expect(AuthManager.getUserFromPublicId(v4())).resolves.toBeNull()
  })

  it.each([
    ['a word', 'someone'],
    ['an empty string', ''],
    ['a public ID with more after it', `${v4()}x`],
    ['a number', 42],
    ['an object', { publicId: v4() }],
  ])(
    'returns null for %s without asking the auth service',
    async (_, publicId) => {
      const fetchMock = authAnswers(500, { error: 'Internal server error' })

      await expect(
        AuthManager.getUserFromPublicId(publicId as string),
      ).resolves.toBeNull()
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('fails on a 404 that is not the auth service saying no user has it', async () => {
    global.fetch = jest.fn<typeof fetch>(
      async () => new Response('Cannot GET', { status: 404 }),
    )

    await expect(AuthManager.getUserFromPublicId(v4())).rejects.toThrow(
      'Failed to fetch user (status=404)',
    )
  })

  it.each([500, 503, 401])(
    'fails when the auth service answers %d',
    async (status) => {
      authAnswers(status, { error: 'Internal server error' })

      await expect(AuthManager.getUserFromPublicId(v4())).rejects.toThrow(
        `Failed to fetch user (status=${status})`,
      )
    },
  )

  it('fails once the auth service has not answered in time', async () => {
    const timer = new AbortController()
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(timer.signal)
    global.fetch = jest.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal
          if (signal?.aborted) reject(signal.reason)
          signal?.addEventListener('abort', () => reject(signal.reason))
        }),
    )

    const lookup = AuthManager.getUserFromPublicId(v4())
    timer.abort(new DOMException('The operation timed out', 'TimeoutError'))

    await expect(lookup).rejects.toThrow('The operation timed out')
    expect(timeout).toHaveBeenCalledWith(10_000)
  })
})
