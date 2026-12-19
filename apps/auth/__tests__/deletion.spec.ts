import { jest } from '@jest/globals'
import { DeletionUseCases } from '../src/useCases/deletion.js'
import { UsersUseCases } from '../src/useCases/users.js'
import { DeletionRequestStatus, User } from '@auto-drive/models'
import { closeDatabase, getDatabase } from '../src/drivers/pg.js'
import { usersRepository } from '../src/repositories/users.js'
import { dbMigration } from './utils/dbMigrate.js'
import { createUnonboardedUser } from './utils/mocks.js'

describe('DeletionUseCases', () => {
  let testUser: User

  beforeAll(async () => {
    await getDatabase()
    await dbMigration.up()

    // Onboard a test user
    const unonboarded = createUnonboardedUser()
    const onboarded = await UsersUseCases.onboardUser(unonboarded)
    if (!onboarded) {
      throw new Error('Failed to onboard test user')
    }
    testUser = onboarded
  })

  afterAll(async () => {
    await closeDatabase()
    await dbMigration.down()
  })

  it('should create a deletion request', async () => {
    const request = await DeletionUseCases.requestDeletion(
      testUser,
      'Testing deletion',
    )

    expect(request).toBeDefined()
    expect(request.userPublicId).toBe(testUser.publicId)
    expect(request.status).toBe(DeletionRequestStatus.Pending)
    expect(request.reason).toBe('Testing deletion')
    expect(request.scheduledAnonymisationAt).toBeDefined()

    // Scheduled date should be approximately 30 days from now
    const scheduledDate = new Date(request.scheduledAnonymisationAt)
    const now = new Date()
    const diffDays =
      (scheduledDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
    expect(diffDays).toBeGreaterThan(29)
    expect(diffDays).toBeLessThan(31)
  })

  it('should return existing request if one is already pending', async () => {
    const request1 = await DeletionUseCases.requestDeletion(testUser)
    const request2 = await DeletionUseCases.requestDeletion(testUser)

    expect(request1.id).toBe(request2.id)
  })

  it('should return deletion status for user', async () => {
    const status = await DeletionUseCases.getDeletionStatus(testUser)

    expect(status).toBeDefined()
    expect(status?.status).toBe(DeletionRequestStatus.Pending)
  })

  it('should cancel a deletion request', async () => {
    const cancelled = await DeletionUseCases.cancelDeletion(testUser)

    expect(cancelled).toBeDefined()
    expect(cancelled?.status).toBe(DeletionRequestStatus.Cancelled)
  })

  it('should return null when no pending request exists', async () => {
    const status = await DeletionUseCases.getDeletionStatus(testUser)
    expect(status).toBeNull()
  })

  it('should return null when cancelling with no pending request', async () => {
    const result = await DeletionUseCases.cancelDeletion(testUser)
    expect(result).toBeNull()
  })

  describe('admin operations', () => {
    it('should throw for non-admin user listing deletion requests', async () => {
      await expect(
        DeletionUseCases.getAllDeletionRequests(testUser),
      ).rejects.toThrow('User does not have admin privileges')
    })

    it('should throw for non-admin user updating admin notes', async () => {
      await expect(
        DeletionUseCases.updateAdminNotes(testUser, 'some-id', 'notes'),
      ).rejects.toThrow('User does not have admin privileges')
    })
  })

  describe('an anonymised account', () => {
    const onboard = async () => {
      const user = await UsersUseCases.onboardUser(createUnonboardedUser())
      if (!user) throw new Error('Failed to onboard user')
      return user
    }

    // With the profile the provider gives for the person.
    const signIn = (user: User) =>
      UsersUseCases.getUserByOAuthUser({
        provider: user.oauthProvider,
        id: user.oauthUserId,
        username: user.oauthUsername,
        avatarUrl: user.oauthAvatarUrl,
      })

    const stored = (user: User) =>
      UsersUseCases.getUserByPublicId(user.publicId)

    // Every state the request can be left in once the account is anonymised.
    it.each([
      ['processing', async () => null],
      ['completed', DeletionUseCases.markAsCompleted],
      ['failed', DeletionUseCases.markAsFailed],
    ])(
      'keeps its anonymised profile at a sign-in, its request left %s',
      async (_, finish) => {
        const user = await onboard()
        const request = await DeletionUseCases.requestDeletion(user)
        await DeletionUseCases.markAsProcessing(request.id)
        await DeletionUseCases.anonymiseUser(request.id)
        await finish(request.id)
        const anonymised = await stored(user)
        expect(anonymised).toMatchObject({
          oauthUsername: expect.stringMatching(/^deleted-user-[0-9a-f]{16}$/),
          oauthAvatarUrl: '',
        })

        const signedIn = await signIn(user)

        expect(signedIn).toEqual(anonymised)
        expect(await stored(user)).toEqual(anonymised)
      },
    )

    it('keeps it when a sign-in overlaps the anonymisation', async () => {
      const user = await onboard()
      const request = await DeletionUseCases.requestDeletion(user)
      await DeletionUseCases.markAsProcessing(request.id)
      // The sign-in has read the row by the time the account is anonymised.
      const read = usersRepository.getUserByOAuthInformation
      const overlap = jest
        .spyOn(usersRepository, 'getUserByOAuthInformation')
        .mockImplementationOnce(async (provider, id) => {
          const row = await read(provider, id)
          await DeletionUseCases.anonymiseUser(request.id)
          return row
        })

      const signedIn = await signIn({
        ...user,
        oauthUsername: 'renamed',
        oauthAvatarUrl: 'https://example.com/renamed.png',
      }).finally(() => overlap.mockRestore())

      const anonymised = await stored(user)
      expect(anonymised).toMatchObject({
        oauthUsername: expect.stringMatching(/^deleted-user-[0-9a-f]{16}$/),
        oauthAvatarUrl: '',
      })
      expect(signedIn).toEqual(anonymised)
    })

    it('still takes a changed profile from the provider until then', async () => {
      const user = await onboard()
      await DeletionUseCases.requestDeletion(user)
      const renamed = {
        ...user,
        oauthUsername: 'renamed',
        oauthAvatarUrl: 'https://example.com/renamed.png',
      }

      const signedIn = await signIn(renamed)

      expect(signedIn).toEqual(renamed)
      expect(await stored(user)).toEqual(renamed)
    })

    it('still takes it for a user row that has no public ID', async () => {
      const { oauthProvider, oauthUserId } = createUnonboardedUser()
      const db = await getDatabase()
      await db.query(
        'INSERT INTO users.users (oauth_provider, oauth_user_id, oauth_username, oauth_avatar_url) VALUES ($1, $2, $3, $4)',
        [
          oauthProvider,
          oauthUserId,
          'before',
          'https://example.com/before.png',
        ],
      )
      const renamed = {
        oauthUsername: 'renamed',
        oauthAvatarUrl: 'https://example.com/renamed.png',
      }

      const signedIn = await UsersUseCases.getUserByOAuthUser({
        provider: oauthProvider,
        id: oauthUserId,
        username: renamed.oauthUsername,
        avatarUrl: renamed.oauthAvatarUrl,
      })

      expect(signedIn).toMatchObject({ ...renamed, publicId: null })
      const { rows } = await db.query(
        'SELECT oauth_username, oauth_avatar_url FROM users.users WHERE oauth_provider = $1 AND oauth_user_id = $2',
        [oauthProvider, oauthUserId],
      )
      expect(rows).toEqual([
        {
          oauth_username: renamed.oauthUsername,
          oauth_avatar_url: renamed.oauthAvatarUrl,
        },
      ])
    })

    it('still takes it for a user row that has no username', async () => {
      const { oauthProvider, oauthUserId } = createUnonboardedUser()
      const db = await getDatabase()
      await db.query(
        'INSERT INTO users.users (oauth_provider, oauth_user_id) VALUES ($1, $2)',
        [oauthProvider, oauthUserId],
      )

      await UsersUseCases.getUserByOAuthUser({
        provider: oauthProvider,
        id: oauthUserId,
        username: 'named',
        avatarUrl: 'https://example.com/named.png',
      })

      const { rows } = await db.query(
        'SELECT oauth_username, oauth_avatar_url FROM users.users WHERE oauth_provider = $1 AND oauth_user_id = $2',
        [oauthProvider, oauthUserId],
      )
      expect(rows).toEqual([
        {
          oauth_username: 'named',
          oauth_avatar_url: 'https://example.com/named.png',
        },
      ])
    })
  })
})
