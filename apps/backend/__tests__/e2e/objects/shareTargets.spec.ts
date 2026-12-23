import { jest } from '@jest/globals'
import type { AddressInfo } from 'net'
import type { Server } from 'http'
import { v4 } from 'uuid'
import { OrganizationRole, UserWithOrganization } from '@auto-drive/models'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { uploadFile } from '../../utils/uploads.js'
import { OwnershipUseCases } from '../../../src/core/index.js'
import { createFrontendApp } from '../../../src/app/apis/frontendApp.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { config } from '../../../src/config.js'

jest.setTimeout(120_000)

describe('Sharing through POST /objects/:cid/share', () => {
  const realFetch = globalThis.fetch
  const outsider = createMockUser()
  const partnerId = v4()
  const member: UserWithOrganization = {
    ...createMockUser(),
    organizationId: partnerId,
    organizationRole: OrganizationRole.Member,
  }
  const endUser: UserWithOrganization = {
    ...createMockUser(),
    oauthProvider: 'web3-wallet',
    organizationId: partnerId,
    organizationRole: OrganizationRole.PartnerEndUser,
    customerReference: 'person-1',
    uploadQuotaBytes: null,
    endUserRemovedAt: null,
  }
  const failingId = v4()
  let server: Server
  let base: string

  // The auth service's answers to GET /users/:publicId.
  const authAnswer = (publicId: string) => {
    if (publicId === endUser.publicId) {
      return new Response(JSON.stringify(endUser), { status: 200 })
    }
    if (publicId === failingId) {
      return new Response('Bad Gateway', { status: 502 })
    }
    return new Response(JSON.stringify({ error: 'User not found' }), {
      status: 404,
    })
  }

  const share = (
    sharer: UserWithOrganization,
    cid: string,
    publicId: string,
  ) => {
    jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(sharer)
    return realFetch(`${base}/objects/${cid}/share`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test',
        'x-auth-provider': 'google',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ publicId }),
    })
  }

  // Everything but the date and the connection.
  const answerOf = async (response: Response) => ({
    status: response.status,
    headers: Object.fromEntries(
      [...response.headers].filter(
        ([name]) => !['date', 'connection', 'keep-alive'].includes(name),
      ),
    ),
    body: await response.text(),
  })

  const isOwnedBy = async (cid: string, user: UserWithOrganization) =>
    (await OwnershipUseCases.getOwners(cid)).some(
      (owner) =>
        owner.oauthProvider === user.oauthProvider &&
        owner.oauthUserId === user.oauthUserId,
    )

  beforeAll(async () => {
    await dbMigration.up()
    const app = createFrontendApp()
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  beforeEach(() => {
    mockRabbitPublish()
    const users = `${config.authService.url}/users/`
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      return url.startsWith(users)
        ? authAnswer(decodeURIComponent(url.slice(users.length)))
        : realFetch(input, init)
    })
  })

  afterEach(() => {
    unmockMethods()
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
    await dbMigration.down()
  })

  it('refuses a partner end user outside the partner exactly as an unknown public id', async () => {
    const cid = await uploadFile(outsider, 'a.txt', v4(), 'text/plain')

    const unknown = await answerOf(await share(outsider, cid, v4()))
    const refused = await answerOf(await share(outsider, cid, endUser.publicId))

    expect(unknown.status).toBe(404)
    expect(JSON.parse(unknown.body)).toEqual({ error: 'User not found' })
    expect(refused).toEqual(unknown)
    expect(await isOwnedBy(cid, endUser)).toBe(false)
  })

  it('lets the partner share with its end user', async () => {
    const cid = await uploadFile(member, 'a.txt', v4(), 'text/plain')

    const response = await share(member, cid, endUser.publicId)

    expect(response.status).toBe(200)
    expect(await isOwnedBy(cid, endUser)).toBe(true)
  })

  it('answers any other failure of the auth service as an error, not a 404', async () => {
    const cid = await uploadFile(outsider, 'a.txt', v4(), 'text/plain')

    const response = await share(outsider, cid, failingId)

    expect(response.status).toBe(500)
  })
})
