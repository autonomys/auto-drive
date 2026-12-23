import { jest } from '@jest/globals'
import express from 'express'
import { Server } from 'http'
import { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { HDNodeWallet, Wallet, getAddress, hexlify } from 'ethers'
import { SiweMessage } from 'siwe'
import {
  EndUserChange,
  OrganizationRole,
  User,
  UserRole,
  deriveUserPublicId,
} from '@auto-drive/models'
import { closeDatabase, getDatabase } from '../src/drivers/pg.js'
import {
  EndUserEnrollment,
  OrganizationsUseCases,
  UsersUseCases,
} from '../src/useCases/index.js'
import {
  organizationMembersRepository,
  organizationMembershipChangesRepository,
  usersRepository,
  walletNoncesRepository,
} from '../src/repositories/index.js'
import {
  enrollmentBodyParser,
  organizationController,
} from '../src/controllers/organization.js'
import { config } from '../src/config.js'
import {
  OrganizationConflictError,
  OrganizationNotFoundError,
  OrganizationValidationError,
} from '../src/errors/organizations.js'
import { DeletionUseCases } from '../src/useCases/deletion.js'
import { dbMigration } from './utils/dbMigrate.js'
import { createUnonboardedUser } from './utils/mocks.js'
import { addPartnerOrigin, signEnrollmentProof } from './utils/enrollmentProof.js'
import { Web3Auth } from '../src/services/authManager/providers/web3.js'

const ACTOR = 'org-admin-public-id'
const WALLET = 'web3-wallet'
const MAX_END_USERS = 100

// Each address's wallet, so enrolling it can carry a proof it signed.
const wallets = new Map<string, HDNodeWallet>()
const newWallet = () => {
  const wallet = Wallet.createRandom()
  wallets.set(wallet.address, wallet)
  return wallet
}
const newAddress = () => newWallet().address
const walletOf = (address: string) => {
  try {
    return wallets.get(getAddress(address))
  } catch {
    return undefined
  }
}

// Every refusal over an address or reference looks the same.
const conflict = () =>
  new OrganizationConflictError(
    'An entry conflicts with an existing user or end user',
  )

const onboard = async (): Promise<User> => {
  const user = await UsersUseCases.onboardUser(createUnonboardedUser())
  if (!user) throw new Error('Failed to onboard user')
  return user
}

const endUser = (
  address: string,
  customerReference: string,
  uploadQuotaBytes: number | null = null,
): EndUserEnrollment => ({ address, customerReference, uploadQuotaBytes })

describe('End users', () => {
  let server: Server
  let baseUrl: string
  let partnerId: string

  beforeAll(async () => {
    await getDatabase()
    await dbMigration.up()
    const app = express()
    // As the auth service mounts them.
    app.post('/organizations/:organizationId/end-users', enrollmentBodyParser)
    app.use(express.json())
    app.use('/organizations', organizationController)
    server = app.listen(0)
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
    await closeDatabase()
    await dbMigration.down()
  })

  beforeEach(async () => {
    partnerId = (await OrganizationsUseCases.createOrganization('Partner')).id
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Each organisation's partner origin, added when it first needs one.
  const origins = new Map<string, string>()
  const originOf = async (organizationId = partnerId) => {
    if (!origins.has(organizationId)) {
      origins.set(organizationId, await addPartnerOrigin(organizationId))
    }
    return origins.get(organizationId) as string
  }
  const proofFor = async (
    address: string,
    organizationId = partnerId,
    overrides = {},
  ) =>
    signEnrollmentProof(
      walletOf(address) as HDNodeWallet,
      await originOf(organizationId),
      overrides,
    )
  // Gives each entry without an enrolment proof one its address signed, as a
  // partner's app does, unless `proofs` is false.
  const withProofs = (endUsers: EndUserEnrollment[], organizationId: string) =>
    Promise.all(
      endUsers.map(async (entry) =>
        entry.enrollmentProof === undefined && walletOf(entry.address)
          ? {
              ...entry,
              enrollmentProof: await proofFor(entry.address, organizationId),
            }
          : entry,
      ),
    )
  const enroll = async (
    endUsers: EndUserEnrollment[],
    {
      organizationId = partnerId,
      maxEndUsers = MAX_END_USERS,
      proofs = true,
    } = {},
  ) =>
    OrganizationsUseCases.enrollEndUsers({
      organizationId,
      endUsers: proofs ? await withProofs(endUsers, organizationId) : endUsers,
      maxEndUsers,
      actor: ACTOR,
    })
  const remove = (address: string, organizationId = partnerId) =>
    OrganizationsUseCases.removeEndUser({
      organizationId,
      address,
      actor: ACTOR,
    })
  // Closes the user's account as the deletion job does once its grace period
  // is over.
  const closeAccount = async (address: string) => {
    const user = (await UsersUseCases.getUserByOAuthUser({
      provider: WALLET,
      id: address,
    })) as User
    const request = await DeletionUseCases.requestDeletion(user)
    await DeletionUseCases.markAsProcessing(request.id)
    await DeletionUseCases.anonymiseUser(request.id)
  }
  const list = (limit = 100, offset = 0, organizationId = partnerId) =>
    OrganizationsUseCases.listEndUsers({ organizationId, limit, offset })
  const membershipOf = (address: string) =>
    organizationMembersRepository.getOrganizationMembershipByUser(
      WALLET,
      address,
    )
  // Every change recorded for the organisation, newest first. The membership
  // history leaves end users' out.
  const changes = async () => {
    const db = await getDatabase()
    const { rows } = await db.query(
      `SELECT * FROM users.organization_membership_changes
       WHERE from_organization_id = $1 OR to_organization_id = $1
       ORDER BY created_at DESC, id`,
      [partnerId],
    )
    return rows.map((row) => ({
      publicId: deriveUserPublicId(row.oauth_provider, row.oauth_user_id),
      fromOrganizationId: row.from_organization_id,
      toOrganizationId: row.to_organization_id,
      role: row.role,
      actor: row.actor,
      actorApiKeyId: row.actor_api_key_id,
      endUserChange: row.end_user_change,
      uploadQuotaBytes:
        row.upload_quota_bytes === null ? null : Number(row.upload_quota_bytes),
    }))
  }

  it('creates an onboarded wallet user under the checksummed address', async () => {
    const address = newAddress()

    const [enrolled] = await enroll([
      endUser(address.toLowerCase(), 'customer-1', 1024),
    ])

    const publicId = deriveUserPublicId(WALLET, address)
    expect(enrolled).toEqual({
      address,
      publicId,
      customerReference: 'customer-1',
      uploadQuotaBytes: 1024,
      createdAt: expect.any(String),
      removedAt: null,
      closedAt: null,
    })
    const user = await usersRepository.getUserByOAuthInformation(
      WALLET,
      address,
    )
    expect(user).toMatchObject({
      public_id: publicId,
      role: UserRole.User,
    })
    // Wallet sign-in finds them by the checksummed address.
    const signedIn = await UsersUseCases.getUserByOAuthUser({
      provider: WALLET,
      id: address,
      username: address,
    })
    expect(signedIn).toMatchObject({ publicId, onboarded: true })
    expect(await membershipOf(address)).toMatchObject({
      organization_id: partnerId,
      role: OrganizationRole.PartnerEndUser,
      customer_reference: 'customer-1',
      upload_quota_bytes: '1024',
      end_user_removed_at: null,
    })
    expect(await changes()).toEqual([
      expect.objectContaining({
        publicId,
        fromOrganizationId: null,
        toOrganizationId: partnerId,
        role: OrganizationRole.PartnerEndUser,
        actor: ACTOR,
        endUserChange: null,
        uploadQuotaBytes: 1024,
      }),
    ])
  })

  it('returns active end users with the same reference and quota unchanged', async () => {
    const [first, second] = [newAddress(), newAddress()]
    const [enrolled] = await enroll([endUser(first, 'customer-1')])

    const again = await enroll([
      endUser(second, 'customer-2'),
      endUser(first.toLowerCase(), 'customer-1'),
    ])

    expect(again).toEqual([
      expect.objectContaining({
        address: second,
        customerReference: 'customer-2',
      }),
      enrolled,
    ])
    expect(await changes()).toHaveLength(2)
    // Another reference for the same person is refused.
    await expect(enroll([endUser(first, 'customer-9')])).rejects.toThrow(
      conflict(),
    )
  })

  it('refuses another quota for an active end user', async () => {
    const address = newAddress()
    const [enrolled] = await enroll([endUser(address, 'customer-1', 1024)])

    for (const quota of [2048, null]) {
      await expect(
        enroll([endUser(address, 'customer-1', quota)]),
      ).rejects.toThrow(conflict())
    }
    await expect(
      enroll([endUser(address, 'customer-1', 1024)]),
    ).resolves.toEqual([enrolled])
  })

  it('refuses an address that already has any other user', async () => {
    const selfSignedUp = newAddress()
    await UsersUseCases.onboardUser(
      (await UsersUseCases.getUserByOAuthUser({
        provider: WALLET,
        id: selfSignedUp,
      }))!,
    )
    const notOnboarded = newAddress()
    await usersRepository.createUser(
      WALLET,
      notOnboarded,
      undefined,
      undefined,
      null as unknown as string,
      UserRole.User,
    )
    const elsewhere = newAddress()
    const otherPartner = (
      await OrganizationsUseCases.createOrganization('Other')
    ).id
    await enroll([endUser(elsewhere, 'customer-1')], {
      organizationId: otherPartner,
    })
    const removedElsewhere = newAddress()
    await enroll([endUser(removedElsewhere, 'customer-2')], {
      organizationId: otherPartner,
    })
    await remove(removedElsewhere, otherPartner)
    const member = newAddress()
    await OrganizationsUseCases.addMember({
      organizationId: partnerId,
      publicId: (await UsersUseCases.onboardUser(
        (await UsersUseCases.getUserByOAuthUser({
          provider: WALLET,
          id: member,
        }))!,
      ))!.publicId,
      role: OrganizationRole.Member,
      actor: ACTOR,
    })

    for (const address of [
      selfSignedUp,
      notOnboarded,
      elsewhere,
      removedElsewhere,
      member,
    ]) {
      await expect(enroll([endUser(address, 'c-1')])).rejects.toThrow(
        conflict(),
      )
    }

    // A batch whose last entry is sure to conflict enrolls nobody, and must
    // not tell whether an earlier entry had a user either.
    const own = newAddress()
    await enroll([endUser(own, 'own', 1024)])
    for (const probed of [selfSignedUp, newAddress()]) {
      await expect(
        enroll([endUser(probed, 'probe'), endUser(own, 'own', 2048)]),
      ).rejects.toThrow(conflict())
    }
  })

  it('answers an address a concurrent sign-up takes like any other conflict', async () => {
    const address = newAddress()
    const entry = {
      ...endUser(address, 'customer-1'),
      enrollmentProof: await proofFor(address),
    }
    // The address signs up after the enrolment read which addresses have a
    // user, so creating its user fails on the unique key.
    jest
      .spyOn(usersRepository, 'getUsersByOAuthUserIds')
      .mockImplementationOnce(async () => {
        await UsersUseCases.onboardUser(
          (await UsersUseCases.getUserByOAuthUser({
            provider: WALLET,
            id: address,
          }))!,
        )
        return []
      })

    await expect(enroll([entry], { proofs: false })).rejects.toThrow(
      conflict(),
    )
    expect((await membershipOf(address))?.role).not.toBe(
      OrganizationRole.PartnerEndUser,
    )
    // A retry gets the same answer.
    await expect(enroll([entry], { proofs: false })).rejects.toThrow(
      conflict(),
    )
  })

  it('refuses a customer reference another end user has, removed or not', async () => {
    const [active, removed, other] = [newAddress(), newAddress(), newAddress()]
    await enroll([
      endUser(active, 'customer-1'),
      endUser(removed, 'customer-2'),
    ])
    await remove(removed)

    for (const reference of ['customer-1', 'customer-2']) {
      await expect(enroll([endUser(other, reference)])).rejects.toThrow(
        conflict(),
      )
    }
    // Nor can a removed end user come back with another's reference.
    await expect(enroll([endUser(removed, 'customer-1')])).rejects.toThrow(
      conflict(),
    )
    // References are unique within an organisation only.
    const otherPartner = (
      await OrganizationsUseCases.createOrganization('Other')
    ).id
    await expect(
      enroll([endUser(other, 'customer-1')], { organizationId: otherPartner }),
    ).resolves.toHaveLength(1)
  })

  it('enrolls all of a batch or none of it', async () => {
    const [first, second, member] = [newAddress(), newAddress(), newAddress()]
    await OrganizationsUseCases.addMember({
      organizationId: partnerId,
      publicId: (await UsersUseCases.onboardUser(
        (await UsersUseCases.getUserByOAuthUser({
          provider: WALLET,
          id: member,
        }))!,
      ))!.publicId,
      role: OrganizationRole.Member,
      actor: ACTOR,
    })
    const changesBefore = await changes()

    // One address in the batch conflicts.
    await expect(
      enroll([endUser(first, 'customer-1'), endUser(member, 'customer-2')]),
    ).rejects.toBeInstanceOf(OrganizationConflictError)

    // Creating the second fails part way: another user has its public ID.
    await usersRepository.createUser(
      'google',
      'squatter',
      undefined,
      undefined,
      deriveUserPublicId(WALLET, second),
      UserRole.User,
    )
    await expect(
      enroll([endUser(first, 'customer-1'), endUser(second, 'customer-2')]),
    ).rejects.toThrow()

    expect(
      await usersRepository.getUserByOAuthInformation(WALLET, first),
    ).toBeUndefined()
    expect(await changes()).toEqual(changesBefore)
    expect((await list()).totalCount).toBe(0)
  })

  it('validates addresses, references and the organization', async () => {
    // From EIP-55, and with the case of its last letter changed.
    const address = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
    const badChecksum = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD'

    for (const endUsers of [
      [endUser('not-an-address', 'c1')],
      [endUser(address.slice(2), 'c1')],
      [endUser(badChecksum, 'c1')],
      [endUser(address, 'c1'), endUser(address.toLowerCase(), 'c2')],
      [endUser(address, 'c1'), endUser(newAddress(), 'c1')],
    ]) {
      await expect(enroll(endUsers)).rejects.toBeInstanceOf(
        OrganizationValidationError,
      )
    }
    await expect(
      enroll([endUser(address, 'c1')], { organizationId: 'no-such-org' }),
    ).rejects.toBeInstanceOf(OrganizationNotFoundError)
    const db = await getDatabase()
    await db.query(
      'UPDATE users.organizations SET archived_at = NOW() WHERE id = $1',
      [partnerId],
    )
    await expect(enroll([endUser(address, 'c1')])).rejects.toBeInstanceOf(
      OrganizationConflictError,
    )
  })

  it('caps the end users that are not removed', async () => {
    const [first, second, third] = [newAddress(), newAddress(), newAddress()]
    const capped = (endUsers: EndUserEnrollment[]) =>
      enroll(endUsers, { maxEndUsers: 2 })
    await capped([endUser(first, 'c1'), endUser(second, 'c2')])

    await expect(capped([endUser(third, 'c3')])).rejects.toThrow(
      new OrganizationConflictError(
        'An organization can have at most 2 end users: it has 2, and this would add 1',
      ),
    )
    // Nothing new to enroll.
    await expect(capped([endUser(first, 'c1')])).resolves.toHaveLength(1)

    // A removed end user does not count.
    await remove(second)
    await expect(capped([endUser(third, 'c3')])).resolves.toHaveLength(1)
    // Enrolling them again would count.
    await expect(capped([endUser(second, 'c2')])).rejects.toThrow(
      new OrganizationConflictError(
        'An organization can have at most 2 end users: it has 2, and this would add 1',
      ),
    )
    expect((await list()).totalCount).toBe(3)
  })

  it('removes an end user, who stays in the organization read-only', async () => {
    const address = newAddress()
    const [enrolled] = await enroll([endUser(address, 'customer-1', 1024)])

    await remove(address.toLowerCase())

    expect(await membershipOf(address)).toMatchObject({
      organization_id: partnerId,
      role: OrganizationRole.PartnerEndUser,
      customer_reference: 'customer-1',
      end_user_removed_at: expect.any(Date),
    })
    const [removal] = await changes()
    expect(removal).toMatchObject({
      publicId: enrolled.publicId,
      fromOrganizationId: partnerId,
      toOrganizationId: null,
      role: OrganizationRole.PartnerEndUser,
      actor: ACTOR,
    })
    const {
      endUsers: [listed],
    } = await list()
    expect(listed).toEqual({ ...enrolled, removedAt: expect.any(String) })

    // Already removed: nothing changes.
    await remove(address)
    expect(await changes()).toHaveLength(2)
    expect((await list()).endUsers[0].removedAt).toBe(listed.removedAt)
  })

  it('removes only end users of the organization', async () => {
    const member = await onboard()
    await OrganizationsUseCases.addMember({
      organizationId: partnerId,
      publicId: member.publicId,
      role: OrganizationRole.Member,
      actor: ACTOR,
    })
    const walletMember = newAddress()
    await OrganizationsUseCases.addMember({
      organizationId: partnerId,
      publicId: (await UsersUseCases.onboardUser(
        (await UsersUseCases.getUserByOAuthUser({
          provider: WALLET,
          id: walletMember,
        }))!,
      ))!.publicId,
      role: OrganizationRole.Member,
      actor: ACTOR,
    })
    const elsewhere = newAddress()
    const otherPartner = (
      await OrganizationsUseCases.createOrganization('Other')
    ).id
    await enroll([endUser(elsewhere, 'customer-1')], {
      organizationId: otherPartner,
    })

    for (const address of [walletMember, elsewhere, newAddress()]) {
      await expect(remove(address)).rejects.toThrow(
        new OrganizationNotFoundError('Not an end user of this organization'),
      )
    }
    await expect(remove('not-an-address')).rejects.toBeInstanceOf(
      OrganizationValidationError,
    )
    expect(await membershipOf(elsewhere)).toMatchObject({
      organization_id: otherPartner,
      end_user_removed_at: null,
    })
  })

  it('enrolls a removed end user again under the same reference only', async () => {
    const address = newAddress()
    const [enrolled] = await enroll([endUser(address, 'customer-1', 1024)])
    await remove(address)

    // A reference is permanent once given: another one would let the person
    // start again with a full quota, and free theirs for someone else.
    await expect(enroll([endUser(address, 'customer-2')])).rejects.toThrow(
      conflict(),
    )
    const [again] = await enroll([endUser(address, 'customer-1', 2048)])

    expect(again).toEqual({
      ...enrolled,
      uploadQuotaBytes: 2048,
      removedAt: null,
    })
    expect(await membershipOf(address)).toMatchObject({
      organization_id: partnerId,
      role: OrganizationRole.PartnerEndUser,
      customer_reference: 'customer-1',
      end_user_removed_at: null,
    })
    const [reenrolment] = await changes()
    expect(reenrolment).toMatchObject({
      publicId: enrolled.publicId,
      fromOrganizationId: null,
      toOrganizationId: partnerId,
      role: OrganizationRole.PartnerEndUser,
    })
    expect(await changes()).toHaveLength(3)
    // Its reference is still its own.
    await expect(enroll([endUser(newAddress(), 'customer-1')])).rejects.toThrow(
      conflict(),
    )
  })

  it('enrolls again after a conflict, and answers 503 while it keeps conflicting', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0)
    // What Aurora DSQL answers when another enrolment committed first. Here
    // it comes after the user was created, which the next run must not see.
    const conflict = () =>
      Object.assign(new Error('change conflicts with another transaction'), {
        code: '40001',
      })
    const recordChange = jest
      .spyOn(organizationMembershipChangesRepository, 'recordChange')
      .mockRejectedValueOnce(conflict())
    const address = newAddress()

    await expect(enroll([endUser(address, 'customer-1')])).resolves.toEqual([
      expect.objectContaining({ address, customerReference: 'customer-1' }),
    ])
    expect(recordChange).toHaveBeenCalledTimes(2)
    expect(await changes()).toHaveLength(1)

    recordChange.mockRejectedValue(conflict())
    const other = newAddress()
    const response = await fetch(
      `${baseUrl}/organizations/${partnerId}/end-users`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.apiSecret}`,
        },
        body: JSON.stringify({
          endUsers: [
            {
              address: other,
              customerReference: 'customer-2',
              enrollmentProof: await proofFor(other),
            },
          ],
          maxEndUsers: MAX_END_USERS,
          actor: ACTOR,
        }),
      },
    )

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Too many concurrent changes, try again',
    })
    expect(recordChange).toHaveBeenCalledTimes(2 + 5)
    expect(
      await usersRepository.getUserByOAuthInformation(WALLET, other),
    ).toBeUndefined()
  })

  it('records the API key behind each change', async () => {
    const address = newAddress()
    await OrganizationsUseCases.enrollEndUsers({
      organizationId: partnerId,
      endUsers: [
        {
          ...endUser(address, 'customer-1'),
          enrollmentProof: await proofFor(address),
        },
      ],
      maxEndUsers: MAX_END_USERS,
      actor: ACTOR,
      actorApiKeyId: 'enrolling-key',
    })
    await OrganizationsUseCases.removeEndUser({
      organizationId: partnerId,
      address,
      actor: ACTOR,
      actorApiKeyId: 'removing-key',
    })
    // Signed in: no key.
    await enroll([endUser(address, 'customer-1')])

    expect(await changes()).toEqual([
      expect.objectContaining({ actor: ACTOR, actorApiKeyId: null }),
      expect.objectContaining({ actor: ACTOR, actorApiKeyId: 'removing-key' }),
      expect.objectContaining({ actor: ACTOR, actorApiKeyId: 'enrolling-key' }),
    ])
  })

  it('leaves end users out of the membership history', async () => {
    const address = newAddress()
    await enroll([endUser(address, 'customer-1')])
    await remove(address)
    await enroll([endUser(address, 'customer-1')])
    const member = await onboard()
    await OrganizationsUseCases.addMember({
      organizationId: partnerId,
      publicId: member.publicId,
      role: OrganizationRole.Member,
      actor: ACTOR,
    })

    expect(await OrganizationsUseCases.getMembershipChanges(partnerId)).toEqual(
      [
        expect.objectContaining({
          publicId: member.publicId,
          toOrganizationId: partnerId,
          role: OrganizationRole.Member,
        }),
      ],
    )
    // Still recorded.
    expect(await changes()).toHaveLength(4)
  })

  it('lists end users a page at a time, removed ones included', async () => {
    const addresses = Array.from({ length: 4 }, () => newAddress())
    // One per transaction, so each has its own enrollment time.
    for (const [i, address] of addresses.entries()) {
      await enroll([endUser(address, `c${i}`)])
    }
    await remove(addresses[1])

    const all = await list()
    expect(all.totalCount).toBe(4)
    expect(all.endUsers.map((e) => [e.address, e.removedAt !== null])).toEqual([
      [addresses[0], false],
      [addresses[1], true],
      [addresses[2], false],
      [addresses[3], false],
    ])
    const pages = [await list(3, 0), await list(3, 3), await list(3, 6)]
    expect(pages.map((p) => p.endUsers.map((e) => e.address))).toEqual([
      addresses.slice(0, 3),
      addresses.slice(3),
      [],
    ])
    expect(pages.map((p) => p.totalCount)).toEqual([4, 4, 4])
    await expect(list(100, 0, 'no-such-org')).rejects.toBeInstanceOf(
      OrganizationNotFoundError,
    )
  })

  it('finds end users by part of their reference or address', async () => {
    const [first, second, third] = Array.from({ length: 3 }, newAddress)
    await enroll([endUser(first, 'Clinic_1')])
    await enroll([endUser(second, 'clinic-2')])
    await enroll([endUser(third, 'other')])
    await remove(second)

    const search = async (term: string, limit = 100) => {
      const { endUsers, totalCount } = await OrganizationsUseCases.listEndUsers({
        organizationId: partnerId,
        limit,
        offset: 0,
        search: term,
      })
      return [endUsers.map((e) => e.address), totalCount]
    }
    expect(await search('CLINIC')).toEqual([[first, second], 2])
    expect(await search('clinic', 1)).toEqual([[first], 2])
    expect(await search(third.toLowerCase())).toEqual([[third], 1])
    // Neither is a wildcard.
    expect(await search('c_1')).toEqual([[first], 1])
    expect(await search('c_2')).toEqual([[], 0])
    expect(await search('%')).toEqual([[], 0])
  })

  it('counts the end users that are not removed, as the cap does', async () => {
    const count = () => OrganizationsUseCases.countActiveEndUsers(partnerId)
    expect(await count()).toBe(0)

    const [first, second, third] = [newAddress(), newAddress(), newAddress()]
    await enroll([
      endUser(first, 'c1'),
      endUser(second, 'c2'),
      endUser(third, 'c3'),
    ])
    expect(await count()).toBe(3)

    // Neither removed end users nor closed accounts count.
    await remove(second)
    await closeAccount(third)
    expect(await count()).toBe(1)
    // Members and other organizations' end users don't count.
    await OrganizationsUseCases.addMember({
      organizationId: partnerId,
      publicId: (await onboard()).publicId,
      role: OrganizationRole.Member,
      actor: ACTOR,
    })
    const otherPartner = (
      await OrganizationsUseCases.createOrganization('Other')
    ).id
    await enroll([endUser(newAddress(), 'c1')], {
      organizationId: otherPartner,
    })
    expect(await count()).toBe(1)

    await expect(
      OrganizationsUseCases.countActiveEndUsers('no-such-org'),
    ).rejects.toBeInstanceOf(OrganizationNotFoundError)
  })

  it('reads members and the end-user count quickly with 10,000 end users', async () => {
    const db = await getDatabase()
    const member = await onboard()
    await OrganizationsUseCases.addMember({
      organizationId: partnerId,
      publicId: member.publicId,
      role: OrganizationRole.Member,
      actor: ACTOR,
    })
    // Every tenth one removed.
    await db.query(
      `INSERT INTO users.users_organizations
         (oauth_provider, oauth_user_id, organization_id, role,
          customer_reference, end_user_removed_at)
       SELECT $1, 'bulk-' || i, $2, $3, 'bulk-' || i,
         CASE WHEN i % 10 = 0 THEN NOW() END
       FROM generate_series(1, 10000) AS i`,
      [WALLET, partnerId, OrganizationRole.PartnerEndUser],
    )

    const started = Date.now()
    const [organization, active] = await Promise.all([
      OrganizationsUseCases.getOrganization(partnerId),
      OrganizationsUseCases.countActiveEndUsers(partnerId),
    ])
    const elapsed = Date.now() - started

    expect(organization.memberships).toEqual([
      { publicId: member.publicId, role: OrganizationRole.Member },
    ])
    expect(active).toBe(9000)
    // The organization page waits on both. A generous bound, for slow CI.
    expect(elapsed).toBeLessThan(500)
  })

  it('leaves end users out of members, member counts and admin search', async () => {
    const member = await onboard()
    await OrganizationsUseCases.addMember({
      organizationId: partnerId,
      publicId: member.publicId,
      role: OrganizationRole.Member,
      actor: ACTOR,
    })
    const [active, removed] = [newAddress(), newAddress()]
    await enroll([endUser(active, 'c1'), endUser(removed, 'c2')])
    await remove(removed)

    const organization = await OrganizationsUseCases.getOrganization(partnerId)
    expect(organization.memberships).toEqual([
      { publicId: member.publicId, role: OrganizationRole.Member },
    ])
    expect(organization.members).toEqual([member.publicId])
    const [summary] = await OrganizationsUseCases.getOrganizationSummaries([
      partnerId,
    ])
    expect(summary.memberCount).toBe(1)
    const found = await UsersUseCases.adminSearchUsers('', partnerId)
    expect(found.map((u) => u.publicId)).toEqual([member.publicId])
    for (const address of [active, removed]) {
      expect(
        await UsersUseCases.adminSearchUsers(
          deriveUserPublicId(WALLET, address),
        ),
      ).toEqual([])
    }
  })

  it('neither gives the end user role nor moves, changes or removes end users', async () => {
    const user = await onboard()
    for (const action of [
      OrganizationsUseCases.addMember,
      OrganizationsUseCases.changeMemberRole,
    ]) {
      await expect(
        action({
          organizationId: partnerId,
          publicId: user.publicId,
          role: OrganizationRole.PartnerEndUser,
          actor: ACTOR,
        }),
      ).rejects.toBeInstanceOf(OrganizationValidationError)
    }

    const [active, removed] = [newAddress(), newAddress()]
    await enroll([endUser(active, 'c1'), endUser(removed, 'c2')])
    await remove(removed)
    const otherPartner = (
      await OrganizationsUseCases.createOrganization('Other')
    ).id
    for (const address of [active, removed]) {
      const publicId = deriveUserPublicId(WALLET, address)
      const before = await membershipOf(address)
      for (const [action, organizationId] of [
        [OrganizationsUseCases.addMember, otherPartner],
        [OrganizationsUseCases.changeMemberRole, partnerId],
        [OrganizationsUseCases.removeMember, partnerId],
      ] as const) {
        await expect(
          action({
            organizationId,
            publicId,
            role: OrganizationRole.Member,
            actor: ACTOR,
          }),
        ).rejects.toBeInstanceOf(OrganizationConflictError)
      }
      expect(await membershipOf(address)).toEqual(before)
    }
  })

  it('serves the end user routes only to the backend', async () => {
    const call = (
      method: string,
      path: string,
      body?: unknown,
      secret: string | undefined = config.apiSecret,
    ) =>
      fetch(`${baseUrl}/organizations/${partnerId}/end-users${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const address = newAddress()
    const enrollmentProof = await proofFor(address)
    const valid = {
      endUsers: [{ address, customerReference: 'customer-1', enrollmentProof }],
      maxEndUsers: 10,
      actor: ACTOR,
    }

    expect((await call('POST', '', valid, 'no')).status).toBe(401)
    for (const body of [
      { ...valid, actor: undefined },
      { ...valid, endUsers: [] },
      { ...valid, endUsers: [address] },
      { ...valid, endUsers: Array(101).fill(valid.endUsers[0]) },
      { ...valid, endUsers: [{ address }] },
      { ...valid, endUsers: [{ address, customerReference: '' }] },
      {
        ...valid,
        endUsers: [{ address, customerReference: 'c', uploadQuotaBytes: 0 }],
      },
      {
        ...valid,
        endUsers: [{ address, customerReference: 'c', uploadQuotaBytes: '1' }],
      },
      { ...valid, endUsers: [{ address: '0x1234', customerReference: 'c' }] },
      ...[
        'proof',
        { message: enrollmentProof.message },
        { ...enrollmentProof, signature: 1 },
        { ...enrollmentProof, message: 'm'.repeat(1025) },
        { ...enrollmentProof, signature: 's'.repeat(201) },
      ].map((proof) => ({
        ...valid,
        endUsers: [{ ...valid.endUsers[0], enrollmentProof: proof }],
      })),
      { ...valid, maxEndUsers: undefined },
      { ...valid, maxEndUsers: -1 },
      { ...valid, actorApiKeyId: 1 },
      { ...valid, actorApiKeyId: '' },
    ]) {
      expect([body, (await call('POST', '', body)).status]).toEqual([body, 400])
    }

    const enrolled = await call('POST', '', { ...valid, actorApiKeyId: 'key' })
    expect(enrolled.status).toBe(200)
    expect(await enrolled.json()).toEqual([
      {
        address,
        publicId: deriveUserPublicId(WALLET, address),
        customerReference: 'customer-1',
        uploadQuotaBytes: null,
        createdAt: expect.any(String),
        removedAt: null,
        closedAt: null,
      },
    ])

    expect((await call('GET', '', undefined, 'no')).status).toBe(401)
    for (const query of [
      '?limit=0',
      '?limit=501',
      '?offset=-1',
      '?limit=a',
      `?search=${'a'.repeat(129)}`,
      '?search=a&search=b',
      '?search=a%00',
    ]) {
      expect([query, (await call('GET', query)).status]).toEqual([query, 400])
    }
    for (const [query, totalCount] of [
      ['?limit=1&offset=0', 1],
      ['?search=', 1],
      ['?search=customer', 1],
      ['?search=nobody', 0],
    ] as const) {
      const listed = await call('GET', query)
      expect(listed.status).toBe(200)
      expect(await listed.json()).toEqual({
        endUsers: totalCount ? [expect.objectContaining({ address })] : [],
        totalCount,
      })
    }

    expect((await call('GET', '/count', undefined, 'no')).status).toBe(401)
    const counted = await call('GET', '/count')
    expect(counted.status).toBe(200)
    expect(await counted.json()).toEqual({ activeCount: 1 })
    expect(
      (
        await fetch(`${baseUrl}/organizations/no-such-org/end-users/count`, {
          headers: { authorization: `Bearer ${config.apiSecret}` },
        })
      ).status,
    ).toBe(404)

    expect((await call('DELETE', `/${address}`, {})).status).toBe(400)
    expect(
      (await call('DELETE', `/${address}`, { actor: ACTOR }, 'no')).status,
    ).toBe(401)
    expect((await call('DELETE', `/${address}`, { actor: ACTOR })).status).toBe(
      204,
    )
    // Removing them again is safe.
    expect((await call('DELETE', `/${address}`, { actor: ACTOR })).status).toBe(
      204,
    )
    expect(
      (await call('DELETE', `/${newAddress()}`, { actor: ACTOR })).status,
    ).toBe(404)
    expect(
      (await call('DELETE', '/not-an-address', { actor: ACTOR })).status,
    ).toBe(400)
  })

  describe('quotas and closed accounts', () => {
    const setQuota = (
      address: string,
      uploadQuotaBytes: number | null,
      actorApiKeyId: string | null = null,
    ) =>
      OrganizationsUseCases.setEndUserQuota({
        organizationId: partnerId,
        address,
        uploadQuotaBytes,
        actor: ACTOR,
        actorApiKeyId,
      })

    it('changes the quota of an active end user and records each change', async () => {
      const address = newAddress()
      await enroll([endUser(address, 'customer-1', 1024)])

      expect(await setQuota(address.toLowerCase(), 2048, 'key')).toEqual(
        expect.objectContaining({ address, uploadQuotaBytes: 2048 }),
      )
      // The same quota again changes nothing.
      await setQuota(address, 2048)
      expect(await setQuota(address, null)).toEqual(
        expect.objectContaining({ uploadQuotaBytes: null }),
      )

      expect(await membershipOf(address)).toMatchObject({
        upload_quota_bytes: null,
      })
      const quotaChange = {
        fromOrganizationId: partnerId,
        toOrganizationId: partnerId,
        role: OrganizationRole.PartnerEndUser,
        actor: ACTOR,
        endUserChange: EndUserChange.QuotaChanged,
      }
      expect(await changes()).toEqual([
        expect.objectContaining({
          ...quotaChange,
          uploadQuotaBytes: null,
          actorApiKeyId: null,
        }),
        expect.objectContaining({
          ...quotaChange,
          uploadQuotaBytes: 2048,
          actorApiKeyId: 'key',
        }),
        expect.objectContaining({
          toOrganizationId: partnerId,
          endUserChange: null,
          uploadQuotaBytes: 1024,
        }),
      ])
      // Enrolling again with the new quota is a retry.
      await expect(enroll([endUser(address, 'customer-1')])).resolves.toEqual([
        expect.objectContaining({ uploadQuotaBytes: null }),
      ])
    })

    it('changes the quota of active end users of the organization only', async () => {
      const removed = newAddress()
      await enroll([endUser(removed, 'customer-1')])
      await remove(removed)
      const elsewhere = newAddress()
      const other = (await OrganizationsUseCases.createOrganization('Other')).id
      await enroll([endUser(elsewhere, 'customer-2')], {
        organizationId: other,
      })

      for (const address of [removed, elsewhere, newAddress()]) {
        await expect(setQuota(address, 1)).rejects.toThrow(
          new OrganizationNotFoundError(
            'Not an active end user of this organization',
          ),
        )
      }
      await expect(setQuota('0x1234', 1)).rejects.toBeInstanceOf(
        OrganizationValidationError,
      )
      expect(await changes()).toHaveLength(2)
    })

    it('keeps the membership of a closed account so its reference stays reserved', async () => {
      const address = newAddress()
      const [enrolled] = await enroll([endUser(address, 'customer-1', 1024)])

      await closeAccount(address)

      const membership = await membershipOf(address)
      expect(membership).toMatchObject({
        organization_id: partnerId,
        role: OrganizationRole.PartnerEndUser,
        customer_reference: 'customer-1',
        end_user_removed_at: expect.any(Date),
        end_user_closed_at: expect.any(Date),
      })
      const { endUsers } = await list()
      expect(endUsers).toEqual([
        {
          ...enrolled,
          removedAt: expect.any(String),
          closedAt: expect.any(String),
        },
      ])
      const [closure] = await changes()
      expect(closure).toMatchObject({
        publicId: enrolled.publicId,
        fromOrganizationId: partnerId,
        toOrganizationId: null,
        role: OrganizationRole.PartnerEndUser,
        actor: enrolled.publicId,
        endUserChange: EndUserChange.AccountClosed,
      })
      // Nobody else gets the reference, and the cap doesn't count them.
      await expect(
        enroll([endUser(newAddress(), 'customer-1')]),
      ).rejects.toThrow(conflict())
      await expect(
        enroll([endUser(newAddress(), 'customer-2')], { maxEndUsers: 1 }),
      ).resolves.toHaveLength(1)

      // The partner can enroll them again, under the same reference.
      const [again] = await enroll([endUser(address, 'customer-1')])
      expect(again).toEqual({
        ...enrolled,
        uploadQuotaBytes: null,
        removedAt: null,
        closedAt: null,
      })
    })

    it('keeps when a removed end user was removed when they close their account', async () => {
      const address = newAddress()
      await enroll([endUser(address, 'customer-1')])
      await remove(address)
      const removedAt = (await membershipOf(address))?.end_user_removed_at

      await closeAccount(address)

      expect(await membershipOf(address)).toMatchObject({
        end_user_removed_at: removedAt,
        end_user_closed_at: expect.any(Date),
      })
    })

    it('closes an account only once, keeping its row', async () => {
      const address = newAddress()
      await enroll([endUser(address, 'customer-1')])
      const user = (await UsersUseCases.getUserByOAuthUser({
        provider: WALLET,
        id: address,
      })) as User
      const request = await DeletionUseCases.requestDeletion(user)
      await DeletionUseCases.markAsProcessing(request.id)
      await DeletionUseCases.anonymiseUser(request.id)
      const closed = await membershipOf(address)

      await DeletionUseCases.anonymiseUser(request.id)

      expect(await membershipOf(address)).toEqual(closed)
      expect(
        (await changes()).filter(
          (change) => change.endUserChange === EndUserChange.AccountClosed,
        ),
      ).toHaveLength(1)
    })

    it('still removes a member who closes their account from the organization', async () => {
      const user = await onboard()
      const request = await DeletionUseCases.requestDeletion(user)
      await DeletionUseCases.markAsProcessing(request.id)
      await DeletionUseCases.anonymiseUser(request.id)

      expect(
        await organizationMembersRepository.getOrganizationMembershipByUser(
          user.oauthProvider,
          user.oauthUserId,
        ),
      ).toBeFalsy()
    })

    it('serves the quota route only to the backend', async () => {
      const address = newAddress()
      await enroll([endUser(address, 'customer-1')])
      const patch = (
        body: unknown,
        target = address,
        secret = config.apiSecret,
      ) =>
        fetch(`${baseUrl}/organizations/${partnerId}/end-users/${target}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify(body),
        })
      const valid = { uploadQuotaBytes: 512, actor: ACTOR }

      expect((await patch(valid, address, 'no')).status).toBe(401)
      for (const body of [
        { actor: ACTOR },
        { ...valid, actor: undefined },
        { ...valid, uploadQuotaBytes: 0 },
        { ...valid, uploadQuotaBytes: 1.5 },
        { ...valid, uploadQuotaBytes: '512' },
        { ...valid, actorApiKeyId: 1 },
      ]) {
        expect([body, (await patch(body)).status]).toEqual([body, 400])
      }
      const changed = await patch({ ...valid, actorApiKeyId: 'key' })
      expect(changed.status).toBe(200)
      expect(await changed.json()).toEqual(
        expect.objectContaining({ address, uploadQuotaBytes: 512 }),
      )
      expect((await patch(valid, newAddress())).status).toBe(404)
      expect((await patch(valid, 'not-an-address')).status).toBe(400)
    })
  })

  describe('enrolment proofs', () => {
    const refused = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (error) => error,
      )
    const refusal = (reason: string, index = 0) =>
      expect.objectContaining({ httpStatus: 400, reason, index })
    const withProof = (
      entry: EndUserEnrollment,
      enrollmentProof: EndUserEnrollment['enrollmentProof'],
    ) => ({ ...entry, enrollmentProof })
    const usedNonces = async () => {
      const db = await getDatabase()
      const { rows } = await db.query(
        'SELECT COUNT(*) AS count FROM users.wallet_nonces',
      )
      return Number(rows[0].count)
    }
    // The proofs recorded with the address's enrolments, oldest first.
    const recordedProofs = async (address: string) => {
      const db = await getDatabase()
      const { rows } = await db.query(
        `SELECT enrollment_message AS message, enrollment_signature AS signature
         FROM users.organization_membership_changes
         WHERE oauth_provider = $1 AND oauth_user_id = $2
           AND from_organization_id IS NULL
         ORDER BY created_at, id`,
        [WALLET, address],
      )
      return rows.map((row) => (row.message === null ? null : row))
    }

    it('refuses a new address without a valid proof from it, and creates nothing', async () => {
      const address = newAddress()
      const wallet = walletOf(address) as HDNodeWallet
      const other = newWallet()
      const otherPartner = (
        await OrganizationsUseCases.createOrganization('Other')
      ).id
      const signed = await proofFor(address)
      const usedBefore = await usedNonces()

      for (const [proof, reason] of [
        [undefined, 'enrollment_proof_missing'],
        [null, 'enrollment_proof_missing'],
        [{ ...signed, message: 'not a message' }, 'enrollment_proof_invalid'],
        [
          await proofFor(address, partnerId, {
            statement: 'Sign in to Auto Drive.',
          }),
          'enrollment_proof_invalid',
        ],
        [
          await proofFor(address, partnerId, { chainId: 490000 }),
          'enrollment_proof_invalid',
        ],
        // Another address's own proof.
        [
          await signEnrollmentProof(other, await originOf()),
          'enrollment_proof_invalid',
        ],
        // The address's message, signed by another key.
        [
          { ...signed, signature: await other.signMessage(signed.message) },
          'enrollment_proof_invalid',
        ],
        [{ ...signed, signature: '0x1234' }, 'enrollment_proof_invalid'],
        // For another organization's origin.
        [
          await signEnrollmentProof(wallet, await originOf(otherPartner)),
          'enrollment_proof_origin_mismatch',
        ],
        [
          await proofFor(address, partnerId, { domain: 'elsewhere.example' }),
          'enrollment_proof_origin_mismatch',
        ],
        [
          await proofFor(address, partnerId, { nonce: '0'.repeat(72) }),
          'enrollment_proof_expired',
        ],
        [
          await proofFor(address, partnerId, {
            expirationTime: new Date(Date.now() - 1000).toISOString(),
          }),
          'enrollment_proof_expired',
        ],
      ] as const) {
        expect([
          reason,
          await refused(
            enroll([withProof(endUser(address, 'customer-1'), proof)], {
              proofs: false,
            }),
          ),
        ]).toEqual([reason, refusal(reason)])
      }

      expect(
        await usersRepository.getUserByOAuthInformation(WALLET, address),
      ).toBeUndefined()
      expect(await changes()).toEqual([])
      expect(await usedNonces()).toBe(usedBefore)
    })

    it('refuses an organization without a partner origin', async () => {
      const unregistered = (
        await OrganizationsUseCases.createOrganization('Unregistered')
      ).id
      const address = newAddress()
      const proof = await signEnrollmentProof(
        walletOf(address) as HDNodeWallet,
        'https://app.unregistered.example',
      )

      expect(
        await refused(
          enroll([withProof(endUser(address, 'customer-1'), proof)], {
            organizationId: unregistered,
            proofs: false,
          }),
        ),
      ).toEqual(refusal('enrollment_proof_origin_mismatch'))
    })

    it('names the first entry whose proof fails, even when another entry conflicts', async () => {
      const [own, missing, invalid] = [newAddress(), newAddress(), newAddress()]
      await enroll([endUser(own, 'own', 1024)])

      // Another quota for an active end user is a conflict, checked after
      // every proof.
      expect(
        await refused(
          enroll(
            [
              endUser(own, 'own', 2048),
              withProof(endUser(invalid, 'invalid'), {
                ...(await proofFor(invalid)),
                signature: '0x',
              }),
              endUser(missing, 'missing'),
            ],
            { proofs: false },
          ),
        ),
      ).toEqual(refusal('enrollment_proof_invalid', 1))
      // With a proof, the conflict is the same 409 as without one.
      await expect(
        enroll([
          withProof(endUser(own, 'own', 2048), await proofFor(own)),
          endUser(missing, 'missing'),
        ]),
      ).rejects.toThrow(conflict())
      // Each proof needs its own nonce.
      const { nonce } = new SiweMessage((await proofFor(missing)).message)
      expect(
        await refused(
          enroll(
            [
              withProof(
                endUser(missing, 'missing'),
                await proofFor(missing, partnerId, { nonce }),
              ),
              withProof(
                endUser(invalid, 'invalid'),
                await proofFor(invalid, partnerId, { nonce }),
              ),
            ],
            { proofs: false },
          ),
        ),
      ).toEqual(refusal('enrollment_proof_invalid', 1))
    })

    it('answers the same whether or not the address has an Auto Drive user', async () => {
      const selfSignedUp = newAddress()
      await UsersUseCases.onboardUser(
        (await UsersUseCases.getUserByOAuthUser({
          provider: WALLET,
          id: selfSignedUp,
        }))!,
      )
      const elsewhere = newAddress()
      const otherPartner = (
        await OrganizationsUseCases.createOrganization('Other')
      ).id
      await enroll([endUser(elsewhere, 'customer-1')], {
        organizationId: otherPartner,
      })
      const stranger = newWallet()

      const answers = []
      for (const address of [newAddress(), selfSignedUp, elsewhere]) {
        for (const proof of [
          null,
          await signEnrollmentProof(stranger, await originOf()),
        ]) {
          const { message, reason, index } = await refused(
            enroll([withProof(endUser(address, 'probe'), proof)], {
              proofs: false,
            }),
          )
          answers.push(JSON.stringify({ message, reason, index }))
        }
      }
      expect(new Set(answers).size).toBe(2)
      expect(answers.slice(0, 2)).toEqual(answers.slice(2, 4))
      expect(answers.slice(0, 2)).toEqual(answers.slice(4, 6))
    })

    it('uses up no proof in a refused batch, and each proof once', async () => {
      const [first, second, member] = [newAddress(), newAddress(), newAddress()]
      await OrganizationsUseCases.addMember({
        organizationId: partnerId,
        publicId: (await UsersUseCases.onboardUser(
          (await UsersUseCases.getUserByOAuthUser({
            provider: WALLET,
            id: member,
          }))!,
        ))!.publicId,
        role: OrganizationRole.Member,
        actor: ACTOR,
      })
      const batch = [
        withProof(endUser(first, 'customer-1'), await proofFor(first)),
        withProof(endUser(second, 'customer-2'), await proofFor(second)),
      ]
      const usedBefore = await usedNonces()

      expect(
        await refused(
          enroll([batch[0], withProof(batch[1], null)], { proofs: false }),
        ),
      ).toEqual(refusal('enrollment_proof_missing', 1))
      await expect(
        enroll([...batch, endUser(member, 'customer-3')]),
      ).rejects.toThrow(conflict())
      expect(await usedNonces()).toBe(usedBefore)

      // The corrected batch, with the same proofs.
      const enrolled = await enroll(batch, { proofs: false })
      expect(enrolled).toHaveLength(2)
      expect(await usedNonces()).toBe(usedBefore + 2)
      // A retry gets the same end users, with the spent proofs or none.
      await expect(enroll(batch, { proofs: false })).resolves.toEqual(enrolled)
      await expect(
        enroll(
          batch.map((entry) => withProof(entry, null)),
          { proofs: false },
        ),
      ).resolves.toEqual(enrolled)
      expect(
        (await changes()).filter(
          (change) => change.role === OrganizationRole.PartnerEndUser,
        ),
      ).toHaveLength(2)

      // A spent proof can't enrol them again once it is needed.
      await closeAccount(first)
      expect(
        await refused(enroll([batch[0]], { proofs: false })),
      ).toEqual(refusal('enrollment_proof_expired'))
      // Nor can a nonce a sign-in used.
      const proof = await proofFor(first)
      const { nonce } = new SiweMessage(proof.message)
      await walletNoncesRepository.markNonceUsed(
        nonce,
        new Date(Date.now() + 60_000),
      )
      expect(
        await refused(enroll([withProof(batch[0], proof)], { proofs: false })),
      ).toEqual(refusal('enrollment_proof_expired'))
    })

    it('needs no proof for a removed end user, and a fresh one after they closed their account', async () => {
      const address = newAddress()
      const proof = await proofFor(address)
      await enroll([withProof(endUser(address, 'customer-1'), proof)])
      await remove(address)

      await expect(
        enroll([endUser(address, 'customer-1')], { proofs: false }),
      ).resolves.toEqual([expect.objectContaining({ removedAt: null })])

      await closeAccount(address)
      expect(
        await refused(
          enroll([endUser(address, 'customer-1')], { proofs: false }),
        ),
      ).toEqual(refusal('enrollment_proof_missing'))
      const fresh = await proofFor(address)
      await expect(
        enroll([withProof(endUser(address, 'customer-1'), fresh)], {
          proofs: false,
        }),
      ).resolves.toEqual([
        expect.objectContaining({ removedAt: null, closedAt: null }),
      ])

      // The proof is kept with each enrolment that needed one.
      expect(await recordedProofs(address)).toEqual([proof, null, fresh])
    })

    it('refuses without a proof someone who closes their account during the enrolment', async () => {
      const address = newAddress()
      await enroll([endUser(address, 'customer-1')])
      const before = await organizationMembersRepository.getEndUsersByUsers(
        partnerId,
        WALLET,
        [address],
        await getDatabase(),
      )
      await closeAccount(address)
      // As read before the closure committed.
      jest
        .spyOn(organizationMembersRepository, 'getEndUsersByUsers')
        .mockResolvedValue(before)

      expect(
        await refused(
          enroll([endUser(address, 'customer-1')], { proofs: false }),
        ),
      ).toEqual(refusal('enrollment_proof_missing'))
      expect(await membershipOf(address)).toMatchObject({
        end_user_closed_at: expect.any(Date),
      })
    })

    it('enrols an address once when one proof is used concurrently', async () => {
      const address = newAddress()
      const entry = withProof(
        endUser(address, 'customer-1'),
        await proofFor(address),
      )

      const [first, second] = await Promise.all([
        enroll([entry], { proofs: false }),
        enroll([entry], { proofs: false }),
      ])
      expect(first).toEqual(second)
      expect(await changes()).toHaveLength(1)

      // Under another reference, the second is a conflict.
      const other = newAddress()
      const proof = await proofFor(other)
      const results = await Promise.allSettled(
        ['customer-2', 'customer-3'].map((reference) =>
          enroll([withProof(endUser(other, reference), proof)], {
            proofs: false,
          }),
        ),
      )
      expect(results.map((r) => r.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ])
      expect(
        results.find((r) => r.status === 'rejected')?.reason,
      ).toStrictEqual(conflict())
    })

    it('spends a nonce once when two organizations enrol with it concurrently', async () => {
      // Different organizations don't wait for each other, so only the nonce
      // can stop the second enrolment.
      const otherPartner = (
        await OrganizationsUseCases.createOrganization('Other')
      ).id
      const { nonce } = Web3Auth.createNonce()
      const [first, second] = [newAddress(), newAddress()]
      const requests = [
        { address: first, organizationId: partnerId },
        { address: second, organizationId: otherPartner },
      ]
      const proofs = await Promise.all(
        requests.map(({ address, organizationId }) =>
          proofFor(address, organizationId, { nonce }),
        ),
      )

      const results = await Promise.allSettled(
        requests.map(({ address, organizationId }, i) =>
          enroll([withProof(endUser(address, 'customer-1'), proofs[i])], {
            organizationId,
            proofs: false,
          }),
        ),
      )
      expect(results.map((r) => r.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ])
      expect(
        results.find((r) => r.status === 'rejected')?.reason,
      ).toEqual(refusal('enrollment_proof_expired'))
    })

    it('answers a refused proof with its reason and entry, and takes 100 entries at the largest sizes', async () => {
      const call = (body: unknown) =>
        fetch(`${baseUrl}/organizations/${partnerId}/end-users`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.apiSecret}`,
          },
          body: JSON.stringify(body),
        })
      const origin = await originOf()

      const missing = await call({
        endUsers: [{ address: newAddress(), customerReference: 'customer-1' }],
        maxEndUsers: MAX_END_USERS,
        actor: ACTOR,
      })
      expect(missing.status).toBe(400)
      expect(await missing.json()).toEqual({
        error: 'An enrolment proof from the address is required',
        reason: 'enrollment_proof_missing',
        index: 0,
      })

      // Each message padded to 1024 characters.
      const endUsers = await Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          const wallet = new Wallet(hexlify(randomBytes(32)))
          const base = (await signEnrollmentProof(wallet, origin)).message
          const proof = await signEnrollmentProof(wallet, origin, {
            requestId: 'r'.repeat(1024 - base.length - '\nRequest ID: '.length),
          })
          expect(proof.message).toHaveLength(1024)
          return {
            address: wallet.address,
            customerReference: `${i}`.padStart(128, '0'),
            uploadQuotaBytes: Number.MAX_SAFE_INTEGER,
            enrollmentProof: proof,
          }
        }),
      )
      const body = {
        endUsers,
        maxEndUsers: MAX_END_USERS,
        actor: ACTOR,
        actorApiKeyId: 'k'.repeat(64),
      }
      expect(JSON.stringify(body).length).toBeGreaterThan(100 * 1024)
      const enrolled = await call(body)
      expect(enrolled.status).toBe(200)
      expect(await enrolled.json()).toHaveLength(100)
    })
  })
})
