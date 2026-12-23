import { OAuthUser } from '@auto-drive/models'
import { config } from '../../../config.js'
import { providerTimeout } from './timeout.js'

type GoogleUser = {
  email: string
  id: string
  verified_email: boolean
  picture: string
  hd: string
}

// Throws unless the token was issued to the web app's client.
const checkClient = async (accessToken: string): Promise<void> => {
  const clientId = config.oauthClients.google.id
  if (!clientId) {
    throw new Error('GOOGLE_AUTH_CLIENT_ID is not set')
  }

  const response = await fetch('https://oauth2.googleapis.com/tokeninfo', {
    method: 'POST',
    body: new URLSearchParams({ access_token: accessToken }),
    signal: providerTimeout(),
  })
  if (!response.ok) {
    throw new Error('Failed to fetch token info')
  }
  const { aud } = (await response.json()) as { aud?: string }
  if (aud !== clientId) {
    throw new Error(`Google token was issued to client ${aud}`)
  }
}

const getUserFromAccessToken = async (
  accessToken: string,
): Promise<OAuthUser> => {
  await checkClient(accessToken)

  const googleUser = await fetch(
    'https://www.googleapis.com/oauth2/v1/userinfo',
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      signal: providerTimeout(),
    },
  ).then((res) => {
    if (res.status >= 400) {
      throw new Error('Failed to fetch user info')
    }
    return res.json() as Promise<GoogleUser>
  })

  return {
    provider: 'google',
    id: googleUser.id,
    username: googleUser.email,
    avatarUrl: googleUser.picture,
  }
}

export const GoogleAuth = {
  getUserFromAccessToken,
}
