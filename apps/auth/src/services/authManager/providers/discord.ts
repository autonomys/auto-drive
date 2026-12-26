import { OAuthUser } from '@auto-drive/models'
import { config } from '../../../config.js'
import { providerTimeout } from './timeout.js'

interface DiscordUser {
  id: string
  username: string
  avatar: string | null
}

// The client the token was issued to and, with the identify scope, the user.
interface DiscordAuthorization {
  application?: { id?: string }
  user?: DiscordUser
}

const getUserFromAccessToken = async (
  accessToken: string,
): Promise<OAuthUser> => {
  const clientId = config.oauthClients.discord.id
  if (!clientId) {
    throw new Error('DISCORD_AUTH_CLIENT_ID is not set')
  }

  const { application, user: discordUser } = await fetch(
    'https://discord.com/api/v10/oauth2/@me',
    {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      signal: providerTimeout(),
    },
  ).then((response) => {
    if (!response.ok) {
      throw new Error('Failed to fetch authorization')
    }
    return response.json() as Promise<DiscordAuthorization>
  })

  if (application?.id !== clientId) {
    throw new Error(`Discord token was issued to client ${application?.id}`)
  }
  if (!discordUser) {
    throw new Error('Discord token has no identify scope')
  }

  const avatarUrl = discordUser.avatar
    ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png?size=64`
    : undefined

  return {
    provider: 'discord',
    id: discordUser.id,
    username: discordUser.username,
    avatarUrl,
  }
}

export const DiscordAuth = {
  getUserFromAccessToken,
}
