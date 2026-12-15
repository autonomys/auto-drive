export const stringify = (value: unknown) => {
  return JSON.stringify(value, (key, value) =>
    typeof value === 'bigint' ? value.toString() : value,
  )
}

export const env = (key: string, defaultValue?: string) => {
  const value = process.env[key]
  if (!value) {
    if (defaultValue) {
      return defaultValue
    }
    throw new Error(`Environment variable ${key} is not set`)
  }
  return value
}

/**
 * The cors `origin` for a comma-separated list. cors compares a browser's
 * Origin exactly, so entries lose trailing slashes and are lowercased. One
 * origin is always sent, and '*' anywhere allows every origin; with several,
 * the request's Origin is sent back when it is one of them.
 */
export const corsOrigin = (value: string | undefined) => {
  const origins = (value ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean)
  if (origins.includes('*')) return '*'
  return origins.length > 1 ? origins : origins[0]
}
