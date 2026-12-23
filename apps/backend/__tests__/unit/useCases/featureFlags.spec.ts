import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { FeatureFlagsUseCases, hasGoogleAuth } from '../../../src/core/featureFlags/index.js'
import { config } from '../../../src/config.js'
import type { User } from '@auto-drive/models'
import type { Request } from 'express'
import {
  getFeatureFlags,
  withUsdcAvailability,
} from '../../../src/core/featureFlags/express.js'
import {
  AuthLookupError,
  AuthManager,
} from '../../../src/infrastructure/services/auth/index.js'

// Minimal User factory — only fields relevant to feature flag checks.
const makeUser = (
  overrides: Partial<Pick<User, 'oauthProvider' | 'oauthUsername'>> = {},
): User =>
  ({
    id: 'u1',
    publicId: 'pub-1',
    oauthProvider: 'google',
    oauthUsername: 'user@example.com',
    role: 'user',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }) as unknown as User

describe('hasGoogleAuth', () => {
  it('returns true for google provider', () => {
    expect(hasGoogleAuth(makeUser({ oauthProvider: 'google' }))).toBe(true)
  })

  it('returns false for github provider', () => {
    expect(hasGoogleAuth(makeUser({ oauthProvider: 'github' }))).toBe(false)
  })

  it('returns false for discord provider', () => {
    expect(hasGoogleAuth(makeUser({ oauthProvider: 'discord' }))).toBe(false)
  })

  it('returns false for web3-wallet provider', () => {
    expect(hasGoogleAuth(makeUser({ oauthProvider: 'web3-wallet' }))).toBe(false)
  })

  it('returns false for null user', () => {
    expect(hasGoogleAuth(null)).toBe(false)
  })
})

// ── API key scenario ──────────────────────────────────────────────────────
// When a request arrives with `x-auth-provider: apikey`, the auth service
// resolves the API key to the owning user.  The returned User object carries
// the *original* oauthProvider of the account (e.g. 'google').  These tests
// verify that such a user passes the Google-auth gate, enabling third-party
// apps to create intents server-side with an API key from a Google-registered
// account.
//
// The fix in apps/auth/src/services/authManager/providers/apikey.ts ensures
// that oauthUsername is resolved from the DB, so staff-only checks that
// depend on oauthUsername (domain / allowlist) also work for API key auth.

describe('hasGoogleAuth — API key inherits oauthProvider', () => {
  it('returns true when API key owner registered via Google', () => {
    // The auth service returns a user whose oauthProvider is 'google'
    // regardless of whether the current request used OAuth or an API key.
    const apiKeyUser = makeUser({ oauthProvider: 'google' })
    expect(hasGoogleAuth(apiKeyUser)).toBe(true)
  })

  it('returns false when API key owner registered via GitHub', () => {
    const apiKeyUser = makeUser({ oauthProvider: 'github' })
    expect(hasGoogleAuth(apiKeyUser)).toBe(false)
  })
})

describe('FeatureFlagsUseCases.get — buyCredits via API key', () => {
  const originalFlags = config.featureFlags.flags
  const originalDomains = config.featureFlags.staffDomains
  const originalAllowlist = config.featureFlags.allowlistedUsernames

  afterEach(() => {
    config.featureFlags.flags = originalFlags
    config.featureFlags.staffDomains = originalDomains
    config.featureFlags.allowlistedUsernames = originalAllowlist
  })

  it('active=true: grants buyCredits for API key from Google-registered account', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: true, staffOnly: false },
    }
    // Simulates the resolved user from an API key whose owner signed up with Google
    const user = makeUser({ oauthProvider: 'google' })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(true)
  })

  it('active=true: blocks API key from non-Google account', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: true, staffOnly: false },
    }
    const user = makeUser({ oauthProvider: 'github' })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(false)
  })

  it('staffOnly=true: grants buyCredits when API key user has oauthUsername on staff domain', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: false, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    // Simulates a fully resolved API key user (with oauthUsername from DB)
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'dev@subspace.network',
    })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(true)
  })

  it('staffOnly=true: grants buyCredits when API key user is in allowlist', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: false, staffOnly: true },
    }
    config.featureFlags.allowlistedUsernames = ['admin@example.com']
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'admin@example.com',
    })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(true)
  })

  it('staffOnly=true: blocks API key user when oauthUsername is undefined (pre-fix behaviour)', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: false, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    // Before the fix, API key auth returned no username — this must fail
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: undefined,
    })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(false)
  })
})

describe('FeatureFlagsUseCases.get — buyCredits gating', () => {
  const originalFlags = config.featureFlags.flags
  const originalDomains = config.featureFlags.staffDomains
  const originalAllowlist = config.featureFlags.allowlistedUsernames

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    // Restore config after each test
    config.featureFlags.flags = originalFlags
    config.featureFlags.staffDomains = originalDomains
    config.featureFlags.allowlistedUsernames = originalAllowlist
  })

  // ── active=true (public mode) ─────────────────────────────────────────────

  it('active=true: returns true for Google user', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: true, staffOnly: false },
    }
    const user = makeUser({ oauthProvider: 'google' })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(true)
  })

  it('active=true: returns false for GitHub user', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: true, staffOnly: false },
    }
    const user = makeUser({ oauthProvider: 'github', oauthUsername: 'user@subspace.network' })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(false)
  })

  it('active=true: returns false for web3-wallet user', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: true, staffOnly: false },
    }
    const user = makeUser({ oauthProvider: 'web3-wallet', oauthUsername: undefined })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(false)
  })

  it('active=true: returns false for unauthenticated (null) user', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: true, staffOnly: false },
    }
    expect(FeatureFlagsUseCases.get(null).buyCredits).toBe(false)
  })

  it('active=true: staff domain user without Google auth is still blocked', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: true, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    // GitHub user with a subspace.network email — not Google auth
    const user = makeUser({
      oauthProvider: 'github',
      oauthUsername: 'dev@subspace.network',
    })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(false)
  })

  // ── active=false, staffOnly=true (staff mode) ─────────────────────────────

  it('staffOnly=true: returns true for staff domain user', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: false, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'dev@subspace.network',
    })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(true)
  })

  it('staffOnly=true: returns true for allowlisted username', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: false, staffOnly: true },
    }
    config.featureFlags.allowlistedUsernames = ['testuser@example.com']
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'testuser@example.com',
    })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(true)
  })

  it('staffOnly=true: returns false for non-staff user', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: false, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'random@gmail.com',
    })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(false)
  })

  it('staffOnly=true: returns false for web3-wallet even with matching domain', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: false, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    const user = makeUser({
      oauthProvider: 'web3-wallet',
      oauthUsername: 'dev@subspace.network',
    })
    expect(FeatureFlagsUseCases.get(user).buyCredits).toBe(false)
  })

  // ── fully disabled ────────────────────────────────────────────────────────

  it('active=false, staffOnly=false: returns false for everyone', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      buyCredits: { active: false, staffOnly: false },
    }
    expect(FeatureFlagsUseCases.get(makeUser({ oauthProvider: 'google' })).buyCredits).toBe(false)
    expect(FeatureFlagsUseCases.get(makeUser({ oauthProvider: 'github' })).buyCredits).toBe(false)
    expect(FeatureFlagsUseCases.get(null).buyCredits).toBe(false)
  })
})

describe('FeatureFlagsUseCases.get — non-buyCredits flags', () => {
  const originalFlags = config.featureFlags.flags
  const originalDomains = config.featureFlags.staffDomains
  const originalAllowlist = config.featureFlags.allowlistedUsernames

  afterEach(() => {
    config.featureFlags.flags = originalFlags
    config.featureFlags.staffDomains = originalDomains
    config.featureFlags.allowlistedUsernames = originalAllowlist
  })

  it('taskManager active=true returns true regardless of user auth', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      taskManager: { active: true },
    }
    expect(FeatureFlagsUseCases.get(null).taskManager).toBe(true)
    expect(FeatureFlagsUseCases.get(makeUser({ oauthProvider: 'github' })).taskManager).toBe(true)
    expect(FeatureFlagsUseCases.get(makeUser({ oauthProvider: 'web3-wallet' })).taskManager).toBe(true)
  })

  it('taskManager active=false returns false', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      taskManager: { active: false },
    }
    expect(FeatureFlagsUseCases.get(makeUser({ oauthProvider: 'google' })).taskManager).toBe(false)
  })

  it('objectMappingArchiver active=true returns true regardless of user auth', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      objectMappingArchiver: { active: true },
    }
    expect(FeatureFlagsUseCases.get(null).objectMappingArchiver).toBe(true)
    expect(FeatureFlagsUseCases.get(makeUser({ oauthProvider: 'web3-wallet' })).objectMappingArchiver).toBe(true)
  })

  it('objectMappingArchiver active=false returns false', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      objectMappingArchiver: { active: false },
    }
    expect(FeatureFlagsUseCases.get(makeUser({ oauthProvider: 'google' })).objectMappingArchiver).toBe(false)
  })

  it('generic staffOnly=true grants access to staff domain users', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      taskManager: { active: false, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'dev@subspace.network',
    })
    expect(FeatureFlagsUseCases.get(user).taskManager).toBe(true)
  })

  it('generic staffOnly=true grants access to allowlisted users', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      taskManager: { active: false, staffOnly: true },
    }
    config.featureFlags.allowlistedUsernames = ['special@example.com']
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'special@example.com',
    })
    expect(FeatureFlagsUseCases.get(user).taskManager).toBe(true)
  })

  it('generic staffOnly=true rejects non-staff users', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      taskManager: { active: false, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'random@gmail.com',
    })
    expect(FeatureFlagsUseCases.get(user).taskManager).toBe(false)
  })

  it('generic staffOnly=true rejects web3-wallet even with matching domain', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      taskManager: { active: false, staffOnly: true },
    }
    config.featureFlags.staffDomains = ['subspace.network']
    const user = makeUser({
      oauthProvider: 'web3-wallet',
      oauthUsername: 'dev@subspace.network',
    })
    expect(FeatureFlagsUseCases.get(user).taskManager).toBe(false)
  })

  it('generic staffOnly=true rejects null user', () => {
    config.featureFlags.flags = {
      ...originalFlags,
      taskManager: { active: false, staffOnly: true },
    }
    expect(FeatureFlagsUseCases.get(null).taskManager).toBe(false)
  })
})

describe('FeatureFlagsUseCases.isStaff', () => {
  const originalDomains = config.featureFlags.staffDomains
  const originalAllowlist = config.featureFlags.allowlistedUsernames

  beforeEach(() => {
    config.featureFlags.staffDomains = ['subspace.network']
    config.featureFlags.allowlistedUsernames = ['friend@example.com', 'octocat']
  })

  afterEach(() => {
    config.featureFlags.staffDomains = originalDomains
    config.featureFlags.allowlistedUsernames = originalAllowlist
  })

  it.each(['dev@subspace.network', 'friend@example.com'])(
    'recognises a Google account %s',
    (oauthUsername) => {
      expect(
        FeatureFlagsUseCases.isStaff(
          makeUser({ oauthProvider: 'google', oauthUsername }),
        ),
      ).toBe(true)
    },
  )

  it.each<[string, string]>([
    ['github', 'octocat'],
    ['github', 'dev@subspace.network'],
    ['discord', 'friend@example.com'],
    ['web3-wallet', 'friend@example.com'],
  ])(
    'does not recognise a %s account named %s',
    (oauthProvider, oauthUsername) => {
      expect(
        FeatureFlagsUseCases.isStaff(
          makeUser({ oauthProvider, oauthUsername }),
        ),
      ).toBe(false)
    },
  )
})

// ── The /features endpoint always answers ─────────────────────────────────
// getFeatureFlags is the public /features handler. It resolves credentials with
// tryAuthenticate, NOT handleAuth: handleAuth answers the request itself (401,
// or 503 when the auth service is unreachable), which would make a stale token
// break the endpoint instead of degrading it to the unauthenticated flags it
// promises.
describe('getFeatureFlags degrades instead of failing', () => {
  const originalFlags = config.featureFlags.flags

  beforeEach(() => {
    config.featureFlags.flags = {
      ...originalFlags,
      taskManager: { active: true, staffOnly: false },
    }
  })

  afterEach(() => {
    config.featureFlags.flags = originalFlags
    jest.restoreAllMocks()
  })

  const reqWithToken = () =>
    ({
      headers: { authorization: 'Bearer stale', 'x-auth-provider': 'apikey' },
    }) as unknown as Request

  it('serves unauthenticated flags when the credential is refused', async () => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockRejectedValue(new AuthLookupError('rejected', true, 401) as never)

    const flags = await getFeatureFlags(reqWithToken())
    expect(flags).toEqual(
      await withUsdcAvailability(FeatureFlagsUseCases.get(null)),
    )
  })

  it('serves unauthenticated flags when the auth service is unreachable', async () => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockRejectedValue(new AuthLookupError('down', false) as never)

    // Previously a 503 here left the frontend with no flags at all.
    const flags = await getFeatureFlags(reqWithToken())
    expect(flags).toEqual(
      await withUsdcAvailability(FeatureFlagsUseCases.get(null)),
    )
  })

  it('uses the resolved user when the credential is good', async () => {
    const user = makeUser({
      oauthProvider: 'google',
      oauthUsername: 'someone@example.com',
    })
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockResolvedValue(user as never)

    const flags = await getFeatureFlags(reqWithToken())
    expect(flags).toEqual(
      await withUsdcAvailability(FeatureFlagsUseCases.get(user)),
    )
  })
})
