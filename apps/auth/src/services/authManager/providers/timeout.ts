// For each request to Google, Discord or GitHub: a provider that doesn't answer
// in time fails the sign-in instead of holding the request open.
export const providerTimeout = () => AbortSignal.timeout(5_000)
