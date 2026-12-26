import { OAuthUser } from '@auto-drive/models'
import { config } from '../../../config.js'
import { providerTimeout } from './timeout.js'

type GitHubUser = {
  id: number
  login: string
  avatar_url: string
}

type GitHubAuthorization = {
  app?: { client_id?: string }
  user?: GitHubUser | null
}

const getUserFromAccessToken = async (
  accessToken: string,
): Promise<OAuthUser> => {
  const { id: clientId, secret } = config.oauthClients.github
  if (!clientId || !secret) {
    throw new Error(
      'GITHUB_AUTH_CLIENT_ID or GITHUB_AUTH_CLIENT_SECRET is not set',
    )
  }

  // Answers 200 only for a token issued to this client.
  const credentials = Buffer.from(`${clientId}:${secret}`).toString('base64')
  const response = await fetch(
    `https://api.github.com/applications/${encodeURIComponent(clientId)}/token`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ access_token: accessToken }),
      signal: providerTimeout(),
    },
  )
  if (response.status !== 200) {
    throw new Error(`Failed to check token: ${response.status}`)
  }
  const { app, user: githubUser } =
    (await response.json()) as GitHubAuthorization
  if (app?.client_id !== clientId) {
    throw new Error(`GitHub token was issued to client ${app?.client_id}`)
  }
  if (!githubUser) {
    throw new Error('GitHub token has no user')
  }

  return {
    provider: 'github',
    // Convert numeric GitHub ID to string if you want a uniform type
    id: githubUser.id.toString(),
    username: githubUser.login,
    avatarUrl: githubUser.avatar_url,
  }
}

export const GitHubAuth = {
  getUserFromAccessToken,
}
