import { createHash } from 'crypto'
import {
  MaybeUser,
  MaybeUserWithOrganization,
  OAuthUser,
  OrganizationRole,
  PaginatedResult,
  User,
  userFromOAuth,
  userFromTable,
  UserOrPublicId,
  UserRole,
  UserWithOrganization,
  deriveUserPublicId,
  SERVICE_USER_PROVIDER,
} from '@auto-drive/models'
import { User as DBUser, usersRepository } from '../repositories/users.js'
import {
  organizationMembersRepository,
  organizationRole,
  uploadQuotaBytes,
} from '../repositories/organizationMembers.js'
import { OrganizationsUseCases, UserMembership } from './organizations.js'
import { createLogger } from '../drivers/logger.js'
import { withTransaction } from '../drivers/pg.js'
import { OrganizationConflictError } from '../errors/organizations.js'

const logger = createLogger('useCases:users')

const getUserByPublicId = async (
  publicId: string,
): Promise<User | undefined> => {
  logger.trace('Fetching user by publicId %s', publicId)
  const dbUser = await usersRepository.getUserByPublicId(publicId)
  if (!dbUser) {
    return undefined
  }

  return userFromTable({
    oauthProvider: dbUser.oauth_provider,
    oauthUserId: dbUser.oauth_user_id,
    publicId: dbUser.public_id,
    role: dbUser.role,
    oauthUsername: dbUser.oauth_username,
    oauthAvatarUrl: dbUser.oauth_avatar_url,
  })
}

const getUsersByPublicIds = async (publicIds: string[]): Promise<User[]> => {
  logger.trace('Fetching users by publicIds %s', publicIds.join(', '))
  const dbUsers = await usersRepository.getUsersByPublicIds(publicIds)

  return dbUsers.map((dbUser) =>
    userFromTable({
      oauthProvider: dbUser.oauth_provider,
      oauthUserId: dbUser.oauth_user_id,
      publicId: dbUser.public_id,
      role: dbUser.role,
      oauthUsername: dbUser.oauth_username,
      oauthAvatarUrl: dbUser.oauth_avatar_url,
    }),
  )
}

const resolveUser = async (
  userOrPublicId: UserOrPublicId,
): Promise<MaybeUser> => {
  if (userOrPublicId === null) {
    throw new Error('User not found (user=null)')
  }

  const isPublicId = typeof userOrPublicId === 'string'
  const user: MaybeUser | undefined = isPublicId
    ? await getUserByPublicId(userOrPublicId)
    : userOrPublicId
  if (!user) {
    logger.warn('User not found %s', userOrPublicId)
    throw new Error('User not found')
  }

  return user
}

export { deriveUserPublicId }

const withMembership = (
  user: User,
  { organization, archivedAt, membership }: UserMembership,
): UserWithOrganization => {
  // When a partner organisation is archived, its end users keep the
  // read-only access of removed end users.
  const endUserRemovedAt =
    membership.end_user_removed_at ??
    (membership.role === OrganizationRole.PartnerEndUser ? archivedAt : null)

  return {
    ...user,
    organizationId: organization.id,
    organizationRole: organizationRole(membership),
    customerReference: membership.customer_reference,
    uploadQuotaBytes: uploadQuotaBytes(membership),
    endUserRemovedAt: endUserRemovedAt?.toISOString() ?? null,
  }
}

const getUserWithOrganization = async (
  user: UserOrPublicId,
): Promise<MaybeUserWithOrganization> => {
  const resolvedUser = await resolveUser(user)

  if (!resolvedUser.onboarded) {
    return { ...resolvedUser, organizationId: null }
  }

  return withMembership(
    resolvedUser,
    await OrganizationsUseCases.getMembershipByUser(resolvedUser),
  )
}

// Null for an unknown public ID. A user in no organisation has
// organizationId null, as in getUsersWithOrganizations.
const findUserWithOrganization = async (
  publicId: string,
): Promise<UserWithOrganization | null> => {
  const user = await getUserByPublicId(publicId)
  if (!user) {
    return null
  }

  const membership = await OrganizationsUseCases.findMembershipByUser(user)
  return membership
    ? withMembership(user, membership)
    : { ...user, organizationId: null }
}

const onboardUser = async (user: MaybeUser): Promise<User | undefined> => {
  logger.debug('Onboarding user %s:%s', user.oauthProvider, user.oauthUserId)
  if (user.onboarded) {
    return user
  }

  const publicId = deriveUserPublicId(user.oauthProvider, user.oauthUserId)

  const updatedUser = await UsersUseCases.initUser(
    user.oauthProvider,
    user.oauthUserId,
    user.oauthUsername,
    user.oauthAvatarUrl,
    publicId,
    UserRole.User,
  )

  logger.debug(
    'Onboarded user %s:%s with publicId %s',
    user.oauthProvider,
    user.oauthUserId,
    publicId,
  )

  return updatedUser
}

// A sign-in recognises an anonymised account by this username, so it has to
// stay what it was for the accounts anonymised so far.
export const anonymisedUsername = (publicId: string): string => {
  const hash = createHash('sha256').update(publicId).digest('hex').slice(0, 16)
  return `deleted-user-${hash}`
}

// Anonymisation leaves a member in no organisation, and a partner's end user
// in a closed membership until the partner enrols them again.
const isAnonymised = async (dbUser: DBUser): Promise<boolean> => {
  // The public_id column is nullable, and a row without one was never
  // anonymised: a deletion request needs the public ID.
  if (
    !dbUser.public_id ||
    dbUser.oauth_username !== anonymisedUsername(dbUser.public_id)
  ) {
    return false
  }

  const membership =
    await organizationMembersRepository.getOrganizationMembershipByUser(
      dbUser.oauth_provider,
      dbUser.oauth_user_id,
    )
  return !membership || membership.end_user_closed_at !== null
}

const getUserByOAuthUser = async (user: OAuthUser): Promise<MaybeUser> => {
  const dbUser = await usersRepository.getUserByOAuthInformation(
    user.provider,
    user.id,
  )
  if (!dbUser) {
    return userFromOAuth({
      oauthProvider: user.provider,
      oauthUserId: user.id,
      oauthUsername: user.username,
      oauthAvatarUrl: user.avatarUrl,
      role: UserRole.User,
    })
  }

  // Signing in does not give an anonymised account its profile back.
  if (await isAnonymised(dbUser)) {
    return userFromTable({
      oauthProvider: dbUser.oauth_provider,
      oauthUserId: dbUser.oauth_user_id,
      oauthUsername: dbUser.oauth_username,
      oauthAvatarUrl: dbUser.oauth_avatar_url,
      publicId: dbUser.public_id,
      role: dbUser.role,
    })
  }

  const username = user.username || dbUser.oauth_username
  const avatarUrl = user.avatarUrl || dbUser.oauth_avatar_url
  if (
    username !== dbUser.oauth_username ||
    avatarUrl !== dbUser.oauth_avatar_url
  ) {
    const updated = await usersRepository.updateProfile(
      user.provider,
      user.id,
      { oauth_username: username, oauth_avatar_url: avatarUrl },
      dbUser.oauth_username,
    )
    // The row changed after it was read, as when the account is anonymised
    // meanwhile, so the sign-in starts again from the row as it is now.
    if (!updated) return getUserByOAuthUser(user)
  }

  return userFromTable({
    oauthProvider: user.provider,
    oauthUserId: user.id,
    oauthUsername: user.username,
    oauthAvatarUrl: user.avatarUrl,
    publicId: dbUser.public_id,
    role: dbUser.role,
  })
}

const searchUsersByPublicId = async (publicId: string): Promise<string[]> => {
  const maxResults = 10
  const dbUsers = await usersRepository.searchUsersByPublicId(
    publicId,
    maxResults,
  )

  return dbUsers.map((e) => e.public_id)
}

/**
 * Admin lookup: users whose publicId contains `query`, plus — when
 * `organizationId` is given — every member of that organization.
 */
const adminSearchUsers = async (
  query: string,
  organizationId?: string,
): Promise<MaybeUserWithOrganization[]> => {
  const maxResults = 20
  const matches = query
    ? await usersRepository.searchUsersByPublicId(query, maxResults)
    : []
  const members = organizationId
    ? await organizationMembersRepository.getOrganizationMemberships(
        organizationId,
      )
    : []

  const publicIds = new Set([
    ...matches.map((u) => u.public_id).filter((id): id is string => !!id),
    ...members.map((m) =>
      deriveUserPublicId(m.oauth_provider, m.oauth_user_id),
    ),
  ])

  return getUsersWithOrganizations([...publicIds])
}

const isAdminUser = async (
  userOrPublicId: UserOrPublicId,
): Promise<boolean> => {
  const user = await resolveUser(userOrPublicId)

  const adminUser = await usersRepository.getUserByOAuthInformation(
    user.oauthProvider,
    user.oauthUserId,
  )

  return adminUser?.role === UserRole.Admin
}

const updateRole = async (
  executor: User,
  userOrPublicId: UserOrPublicId,
  role: UserRole,
) => {
  logger.info('Updating role to %s by admin %s', role, executor.publicId)
  const isAdmin = await isAdminUser(executor)
  if (!isAdmin) {
    throw new Error('User does not have admin privileges')
  }
  if (!Object.values(UserRole).includes(role)) {
    throw new Error('Invalid role')
  }

  const user = await resolveUser(userOrPublicId)
  // An organisation's API keys must never act as an Auto Drive admin.
  if (user.oauthProvider === SERVICE_USER_PROVIDER) {
    throw new OrganizationConflictError('A service user cannot be given a role')
  }
  // Nor may a partner end user.
  if (
    role === UserRole.Admin &&
    user.onboarded &&
    (await OrganizationsUseCases.isPartnerEndUser(user))
  ) {
    throw new OrganizationConflictError(
      'A partner end user cannot be made an admin',
    )
  }

  return usersRepository.updateRole(user.oauthProvider, user.oauthUserId, role)
}

const initUser = async (
  oauthProvider: string,
  oauthUserId: string,
  oauthUsername: string | undefined,
  oauthAvatarUrl: string | undefined,
  publicId: string,
  role: UserRole,
): Promise<User> => {
  logger.info('Initializing new user %s', publicId)
  // One transaction: a user committed without an organisation would count as
  // onboarded and never get one.
  return withTransaction(async (db) => {
    const user = await usersRepository.createUser(
      oauthProvider,
      oauthUserId,
      oauthUsername,
      oauthAvatarUrl,
      publicId,
      role,
      db,
    )
    if (!user) {
      throw new Error('User creation failed')
    }

    const onboardedUser = userFromTable({
      oauthProvider: user.oauth_provider,
      oauthUserId: user.oauth_user_id,
      oauthUsername: user.oauth_username,
      oauthAvatarUrl: user.oauth_avatar_url,
      publicId: user.public_id,
      role: user.role,
    })
    await OrganizationsUseCases.initOrganization(onboardedUser, db)

    return onboardedUser
  })
}

export const getPaginatedUserList = async (
  executor: User,
  page: number = 1,
  limit: number = 10,
): Promise<PaginatedResult<User>> => {
  logger.trace(
    'Paginated user list requested by %s page=%d limit=%d',
    executor.publicId,
    page,
    limit,
  )
  const isAdmin = await isAdminUser(executor)
  if (!isAdmin) {
    throw new Error('User does not have admin privileges')
  }

  const { totalCount, rows } = await usersRepository.getPaginatedUsers(
    page,
    limit,
  )

  return {
    totalCount,
    rows: rows.map((user) =>
      userFromTable({
        oauthProvider: user.oauth_provider,
        oauthUserId: user.oauth_user_id,
        publicId: user.public_id,
        role: user.role,
      }),
    ),
  }
}

const getUsersWithOrganizations = async (
  publicIds: string[],
): Promise<MaybeUserWithOrganization[]> => {
  const users = await getUsersByPublicIds(publicIds)
  const onboardedUsers = users.filter((u) => u.onboarded)

  const memberships =
    await organizationMembersRepository.getOrganizationMembershipsByUsers(
      onboardedUsers.map((u) => ({
        oauthProvider: u.oauthProvider,
        oauthUserId: u.oauthUserId,
      })),
    )

  // At most one membership per user (users_organizations_user_key).
  const orgByUser = new Map(
    memberships.map((m) => [
      `${m.oauth_provider}:${m.oauth_user_id}`,
      m.organization_id,
    ]),
  )

  return users.map((user) => {
    if (!user.onboarded) {
      return { ...user, organizationId: null }
    }
    const orgId =
      orgByUser.get(`${user.oauthProvider}:${user.oauthUserId}`) || null
    return { ...user, organizationId: orgId }
  })
}

export const UsersUseCases = {
  onboardUser,
  getUserByOAuthUser,
  getUserByPublicId,
  getUsersByPublicIds,
  searchUsersByPublicId,
  adminSearchUsers,
  isAdminUser,
  updateRole,
  resolveUser,
  initUser,
  getUserWithOrganization,
  findUserWithOrganization,
  getUsersWithOrganizations,
  getPaginatedUserList,
}
