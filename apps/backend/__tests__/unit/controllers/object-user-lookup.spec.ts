import {
  describe,
  it,
  expect,
  jest,
  beforeAll,
  afterAll,
  afterEach,
} from '@jest/globals'
import express from 'express'
import { AddressInfo } from 'net'
import { Server } from 'http'
import { v4 } from 'uuid'
import { UserWithOrganization } from '@auto-drive/models'
import { objectController } from '../../../src/app/controllers/object.js'
import { config } from '../../../src/config.js'
import { OwnershipUseCases } from '../../../src/core/objects/ownership.js'
import { DownloadUseCase } from '../../../src/core/downloads/index.js'
import { publishedObjectsRepository } from '../../../src/infrastructure/repositories/objects/publishedObjects.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../../utils/mocks.js'

// What the auth service answers for an account that was deleted.
const anonymised = (user: UserWithOrganization): UserWithOrganization => ({
  ...user,
  oauthUsername: 'deleted-user-0123456789abcdef',
  oauthAvatarUrl: '',
  organizationId: null,
})

describe('Object routes that look a user up by public ID', () => {
  const realFetch = global.fetch
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    const app = express()
    app.use(express.json())
    app.use('/objects', objectController)
    server = app.listen(0)
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  afterEach(() => {
    global.fetch = realFetch
    jest.restoreAllMocks()
  })

  // Answers GET /users/:publicId on the auth service with `status` and
  // `body`; every other request goes out as usual.
  const authAnswers = (status: number, body?: unknown) => {
    const lookups: string[] = []
    global.fetch = jest.fn<typeof fetch>(async (url, init) => {
      const target = String(url)
      if (!target.startsWith(`${config.authService.url}/users/`)) {
        return realFetch(url, init)
      }
      lookups.push(target)
      return new Response(JSON.stringify(body), { status })
    })
    return lookups
  }

  describe('POST /objects/:cid/share', () => {
    const owner = createMockUser()
    const cid = 'bafkreishared'

    const share = async (publicId: unknown) => {
      jest
        .spyOn(AuthManager, 'getUserFromAccessToken')
        .mockResolvedValue(owner)
      jest.spyOn(OwnershipUseCases, 'getAdmins').mockResolvedValue([
        {
          cid,
          oauth_provider: owner.oauthProvider,
          oauth_user_id: owner.oauthUserId,
          is_admin: true,
          marked_as_deleted: null,
        },
      ])
      const setOwner = jest
        .spyOn(OwnershipUseCases, 'setUserAsOwner')
        .mockResolvedValue(undefined)

      const response = await fetch(`${baseUrl}/objects/${cid}/share`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer token',
          'x-auth-provider': 'apikey',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ publicId }),
      })
      return { response, setOwner }
    }

    it('shares with a user the auth service knows', async () => {
      const sharee = createMockUser()
      authAnswers(200, sharee)

      const { response, setOwner } = await share(sharee.publicId)

      expect(response.status).toBe(200)
      expect(setOwner).toHaveBeenCalledWith(sharee, cid)
    })

    it('answers 404 for a public ID no user has', async () => {
      authAnswers(404, { error: 'User not found' })

      const { response, setOwner } = await share(v4())

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'User not found' })
      expect(setOwner).not.toHaveBeenCalled()
    })

    it('answers 404 for a deleted account', async () => {
      const deleted = anonymised(createMockUser())
      authAnswers(200, deleted)

      const { response, setOwner } = await share(deleted.publicId)

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'User not found' })
      expect(setOwner).not.toHaveBeenCalled()
    })

    it.each([
      ['a word', 'someone'],
      ['a number', 42],
    ])(
      'answers 400 for %s without asking the auth service',
      async (_, publicId) => {
        const lookups = authAnswers(500, { error: 'Internal server error' })

        const { response, setOwner } = await share(publicId)

        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
          error: 'Missing or invalid `publicId` in request body',
        })
        expect(lookups).toEqual([])
        expect(setOwner).not.toHaveBeenCalled()
      },
    )

    it('answers 500 when the lookup fails', async () => {
      authAnswers(500, { error: 'Internal server error' })

      const { response, setOwner } = await share(v4())

      expect(response.status).toBe(500)
      expect(setOwner).not.toHaveBeenCalled()
    })
  })

  describe('GET /objects/:id/public', () => {
    const publishedBy = (publicId: string) => {
      jest
        .spyOn(publishedObjectsRepository, 'getPublishedObjectById')
        .mockResolvedValue({ id: 'link', cid: 'bafkreipublished', publicId })
      return jest.spyOn(DownloadUseCase, 'downloadObjectByUser')
    }

    it.each([
      [
        'was deleted',
        () => {
          const deleted = anonymised(createMockUser())
          authAnswers(200, deleted)
          return deleted.publicId!
        },
      ],
      [
        'no longer exists',
        () => {
          authAnswers(404, { error: 'User not found' })
          return v4()
        },
      ],
    ])('answers 404 when its creator %s', async (_, creator) => {
      const download = publishedBy(creator())

      const response = await fetch(`${baseUrl}/objects/link/public`)

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({
        error: 'User does not have a account',
      })
      expect(download).not.toHaveBeenCalled()
    })
  })
})
