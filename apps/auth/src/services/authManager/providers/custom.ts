import jwt from 'jsonwebtoken'
import {
  OAuthUser,
  UserRole,
  CustomAccessTokenPayload,
  CustomRefreshTokenPayload,
  CustomTokenPayload,
  MaybeUser,
  isPartnerEndUser,
} from '@auto-drive/models'
import { v4 } from 'uuid'
import { jwtTokenRegistry } from '../../../repositories/jwt.js'
import { organizationMembersRepository } from '../../../repositories/organizationMembers.js'
import {
  OrganizationsUseCases,
  UsersUseCases,
} from '../../../useCases/index.js'
import { config } from '../../../config.js'

export const CUSTOM_JWT_PROVIDER = 'custom-jwt'

const JWT_SECRET = Buffer.from(config.jwtSecret, 'base64').toString('utf-8')
const JWT_SECRET_ALGORITHM = config.jwtSecretAlgorithm as jwt.Algorithm

// A token refused for what it is (not issued here, expired, revoked), as
// opposed to a failure while checking it.
export class InvalidTokenError extends Error {}

const verifyToken = (token: string, message: string): jwt.JwtPayload => {
  let decoded: string | jwt.JwtPayload
  try {
    decoded = jwt.verify(token, JWT_SECRET, {
      algorithms: [JWT_SECRET_ALGORITHM],
    })
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) {
      throw new InvalidTokenError(message)
    }
    throw error
  }
  if (typeof decoded === 'string') {
    throw new InvalidTokenError(message)
  }
  return decoded
}

// Applies to access and refresh tokens alike.
const isIssuedBeforeCutoff = ({ iat }: jwt.JwtPayload) =>
  config.revokeTokenEmittedBeforeInSeconds > 0 &&
  !!iat &&
  iat < config.revokeTokenEmittedBeforeInSeconds

const getUserFromAccessToken = async (
  accessToken: string,
): Promise<OAuthUser> => {
  const decoded = verifyToken(accessToken, 'Invalid access token')

  if (isIssuedBeforeCutoff(decoded)) {
    throw new InvalidTokenError('Invalid access token')
  }

  if (decoded.isRefreshToken) {
    throw new InvalidTokenError('Invalid access token')
  }

  // A partner end user's access token has no refresh token to check. It lasts
  // until it expires, unless they close their account first: removal keeps
  // their read-only access, closing ends it.
  if (decoded.refreshTokenId === null) {
    const membership =
      await organizationMembersRepository.getOrganizationMembershipByUser(
        decoded.oauthProvider,
        decoded.oauthUserId,
      )
    if (membership?.end_user_closed_at) {
      throw new InvalidTokenError('Invalid access token')
    }
  } else {
    const isPresent = await jwtTokenRegistry.isPresentOnRegistry(
      decoded.refreshTokenId,
    )
    if (!isPresent) {
      throw new InvalidTokenError('Invalid access token')
    }
  }

  return {
    provider: decoded.oauthProvider,
    id: decoded.oauthUserId,
    username: decoded.oauthUsername,
    avatarUrl: decoded.oauthAvatarUrl,
  }
}

const createAccessToken = async (
  maybeUser: MaybeUser,
  refreshTokenId: string | null,
) => {
  const user = await UsersUseCases.getUserByOAuthUser({
    provider: maybeUser.oauthProvider,
    id: maybeUser.oauthUserId,
    username: maybeUser.oauthUsername,
    avatarUrl: maybeUser.oauthAvatarUrl,
  })

  const userInfo = user.onboarded
    ? await UsersUseCases.getUserWithOrganization(user)
    : null

  // Partner end users get a role of their own, which has no Hasura
  // permissions.
  const roles =
    userInfo?.onboarded && isPartnerEndUser(userInfo)
      ? ['partner_end_user']
      : user.role === UserRole.Admin
        ? ['app-admin', 'user']
        : ['user']
  const defaultRole = roles[0]

  const payload: CustomAccessTokenPayload = {
    id: v4(),
    isRefreshToken: false,
    oauthProvider: user.oauthProvider,
    oauthUserId: user.oauthUserId,
    oauthUsername: user.oauthUsername,
    oauthAvatarUrl: user.oauthAvatarUrl,
    refreshTokenId,
    'https://hasura.io/jwt/claims': {
      'x-hasura-default-role': defaultRole,
      'x-hasura-allowed-roles': roles,
      'x-hasura-oauth-provider': user.oauthProvider,
      'x-hasura-oauth-user-id': user.oauthUserId,
      'x-hasura-organization-id': userInfo?.organizationId ?? 'none',
      'x-hasura-public-id': userInfo?.publicId ?? 'none',
    },
  }

  return jwt.sign(payload, JWT_SECRET, {
    expiresIn: '1h',
    algorithm: JWT_SECRET_ALGORITHM,
  })
}

const createRefreshToken = async (user: MaybeUser) => {
  const payload: CustomRefreshTokenPayload = {
    isRefreshToken: true,
    oauthProvider: user.oauthProvider,
    oauthUserId: user.oauthUserId,
    oauthUsername: user.oauthUsername,
    oauthAvatarUrl: user.oauthAvatarUrl,
    id: v4(),
  }

  await jwtTokenRegistry.addTokenToRegistry(payload.id)

  return jwt.sign(payload, JWT_SECRET, {
    expiresIn: '7d',
    algorithm: JWT_SECRET_ALGORITHM,
  })
}

const getIdFromRefreshToken = (refreshToken: string) => {
  const decoded = jwt.decode(refreshToken) as CustomRefreshTokenPayload
  return decoded.id
}

// Partner end users get no refresh token: they sign in again when their
// access token expires.
const createSessionTokens = async (
  user: MaybeUser,
): Promise<{ accessToken: string; refreshToken: string | null }> => {
  if (user.onboarded && (await OrganizationsUseCases.isPartnerEndUser(user))) {
    return {
      accessToken: await createAccessToken(user, null),
      refreshToken: null,
    }
  }

  const refreshToken = await createRefreshToken(user)
  const refreshTokenId = getIdFromRefreshToken(refreshToken)

  const accessToken = await createAccessToken(user, refreshTokenId)

  return { accessToken, refreshToken }
}

const getUserFromRefreshToken = async (
  refreshToken: string,
): Promise<MaybeUser> => {
  const decoded = verifyToken(
    refreshToken,
    'Invalid refresh token',
  ) as CustomAccessTokenPayload
  if (!decoded.isRefreshToken) {
    throw new InvalidTokenError('Invalid refresh token')
  }
  if (isIssuedBeforeCutoff(decoded)) {
    throw new InvalidTokenError('Invalid refresh token')
  }

  const isPresentOnRegistry = await jwtTokenRegistry.isPresentOnRegistry(
    decoded.id,
  )
  if (!isPresentOnRegistry) {
    throw new InvalidTokenError('Invalid refresh token')
  }

  return UsersUseCases.getUserByOAuthUser({
    provider: decoded.oauthProvider,
    id: decoded.oauthUserId,
    username: decoded.oauthUsername,
    avatarUrl: decoded.oauthAvatarUrl,
  })
}

const refreshAccessToken = async (refreshToken: string): Promise<string> => {
  const decoded = verifyToken(
    refreshToken,
    'Invalid refresh token',
  ) as CustomRefreshTokenPayload

  const user = await getUserFromRefreshToken(refreshToken)

  return createAccessToken(user, decoded.id)
}

const invalidateRefreshToken = async (refreshOrAccessToken: string) => {
  const decoded = verifyToken(
    refreshOrAccessToken,
    'Invalid refresh token',
  ) as CustomTokenPayload
  const id = decoded.isRefreshToken ? decoded.id : decoded.refreshTokenId

  // A partner end user's access token has no refresh token to remove.
  if (id) {
    await jwtTokenRegistry.removeTokenFromRegistry(id)
  }
}

export const CustomJWTAuth = {
  getUserFromAccessToken,
  getUserFromRefreshToken,
  createSessionTokens,
  createAccessToken,
  refreshAccessToken,
  invalidateRefreshToken,
}
