import {
  User,
  Owner,
  OwnerRole,
  UserWithOrganization,
  isAdminUser,
  isPartnerEndUser,
} from '@auto-drive/models'
import { err, ok, Result } from 'neverthrow'
import { ownershipRepository } from '../../infrastructure/repositories/index.js'
import { ForbiddenError } from '../../errors/index.js'

const setUserAsOwner = async (user: User, cid: string) => {
  await ownershipRepository.setUserAsOwner(
    cid,
    user.oauthProvider,
    user.oauthUserId,
  )
}

const setUserAsAdmin = async (user: User, cid: string) => {
  await ownershipRepository.setUserAsAdmin(
    cid,
    user.oauthProvider,
    user.oauthUserId,
  )
}

const setObjectAsDeleted = async (user: User, cid: string) => {
  await ownershipRepository.updateDeletedAt(
    user.oauthProvider,
    user.oauthUserId,
    cid,
    new Date(),
  )
}

const restoreObject = async (user: User, cid: string) => {
  await ownershipRepository.updateDeletedAt(
    user.oauthProvider,
    user.oauthUserId,
    cid,
    null,
  )
}

const toOwner = (ownership: {
  oauth_provider: string
  oauth_user_id: string
  is_admin: boolean
}): Owner => ({
  oauthProvider: ownership.oauth_provider,
  oauthUserId: ownership.oauth_user_id,
  role: ownership.is_admin ? OwnerRole.ADMIN : OwnerRole.VIEWER,
})

const getOwners = async (cid: string): Promise<Owner[]> => {
  const ownerships = await ownershipRepository.getOwnerships(cid)

  return ownerships.map(toOwner)
}

const getAdmins = async (cid: string) => {
  return ownershipRepository.getAdmins(cid)
}

// The same rule as the Hasura roles: admins see every active owner plus their
// own removed rows, other users see their own rows in any state, and anonymous
// viewers see none
const withVisibleOwners = async <T extends { owners: Owner[] }>(
  object: T,
  cid: string,
  viewer: User | null,
): Promise<T> => {
  if (!viewer) return { ...object, owners: [] }

  const ownerships = await ownershipRepository.getAllOwnerships(cid)
  const owners = ownerships
    .filter(
      (ownership) =>
        (ownership.oauth_provider === viewer.oauthProvider &&
          ownership.oauth_user_id === viewer.oauthUserId) ||
        (isAdminUser(viewer) && !ownership.marked_as_deleted),
    )
    .map(toOwner)

  return { ...object, owners }
}

// Partner end users act only on objects they own, an object shared with them
// or in a folder they own included. Everyone else is not affected.
const authorizePartnerEndUser = async (
  user: UserWithOrganization,
  cid: string,
): Promise<Result<void, ForbiddenError>> => {
  if (
    !isPartnerEndUser(user) ||
    (await ownershipRepository.isOwner(
      cid,
      user.oauthProvider,
      user.oauthUserId,
    ))
  ) {
    return ok()
  }
  return err(
    new ForbiddenError('Partner end users can only use their own files'),
  )
}

// Whether the user uploaded the object, or a folder that contains it.
const isUploader = (user: User, cid: string): Promise<boolean> =>
  ownershipRepository.isOwner(cid, user.oauthProvider, user.oauthUserId, true)

export const OwnershipUseCases = {
  isUploader,
  setUserAsOwner,
  setUserAsAdmin,
  setObjectAsDeleted,
  getOwners,
  getAdmins,
  restoreObject,
  withVisibleOwners,
  authorizePartnerEndUser,
}
