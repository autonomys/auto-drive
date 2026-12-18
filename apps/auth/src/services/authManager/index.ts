import { OAuthUser } from '@auto-drive/models'
import { ApiKeyAuth } from './providers/apikey.js'
import { CUSTOM_JWT_PROVIDER, CustomJWTAuth } from './providers/custom.js'
import {
  DiscordAuth,
  GitHubAuth,
  GoogleAuth,
  Web3Auth,
} from './providers/index.js'

// Only requests that pass allowOAuthTokens() may use these.
const OAUTH_PROVIDERS = new Map([
  ['google', GoogleAuth],
  ['discord', DiscordAuth],
  ['github', GitHubAuth],
])

const isOAuthProvider = (provider: string) => OAUTH_PROVIDERS.has(provider)

const getUserFromAccessToken = async (
  provider: string,
  accessToken: string,
): Promise<OAuthUser> => {
  switch (provider) {
    case 'apikey':
      return ApiKeyAuth.getUserFromApiKey(accessToken)
    case CUSTOM_JWT_PROVIDER:
      return CustomJWTAuth.getUserFromAccessToken(accessToken)
    case 'web3-wallet':
      return Web3Auth.getUserFromAccessToken(accessToken)
    default: {
      const oauthProvider = OAUTH_PROVIDERS.get(provider)
      if (!oauthProvider) throw new Error('Invalid provider')
      return oauthProvider.getUserFromAccessToken(accessToken)
    }
  }
}

export const AuthManager = {
  isOAuthProvider,
  getUserFromAccessToken,
}
