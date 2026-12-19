import { BaseError } from 'viem'

// Configured URLs that can carry credentials in their user info, path or query:
// a provider API key, a database or broker password, a webhook token. Read from
// process.env rather than config.ts, because config.ts loads modules that log.
const CREDENTIAL_URL_VARIABLES = [
  'ETH_CHAIN_ENDPOINT',
  'EVM_CHAIN_ENDPOINT',
  'RPC_ENDPOINT',
  'DATABASE_URL',
  'RABBITMQ_URL',
  'GRAPH_SUBGRAPH_URL',
  'SLACK_WEBHOOK_URL',
]

const REDACTED = '[redacted]'

interface ParsedUrl {
  url: URL
  hasScheme: boolean
}

interface Replacement {
  form: string
  replacement: string
}

const tryParse = (value: string): URL | undefined => {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

const parseWithHost = (value: string): URL | undefined => {
  const url = tryParse(value)
  return url?.host ? url : undefined
}

// A value without a scheme, like `rpc.example.com/v2/<key>`, makes every
// request fail, and the error message quotes it whole.
const parse = (value: string): ParsedUrl | undefined => {
  const withScheme = parseWithHost(value)
  if (withScheme) {
    return { url: withScheme, hasScheme: true }
  }
  const withoutScheme = parseWithHost(`http://${value}`)
  return withoutScheme && { url: withoutScheme, hasScheme: false }
}

const hasSecretParts = (url: URL): boolean =>
  Boolean(
    url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== '' && url.pathname !== '/'),
  )

const redactedForm = ({ url, hasScheme }: ParsedUrl): string =>
  `${hasScheme ? `${url.protocol}//` : ''}${url.host}/${REDACTED}`

const jsonEscape = (text: string): string => JSON.stringify(text).slice(1, -1)

const replacementsFor = (value: string): Replacement[] => {
  const parsed = parse(value)
  if (parsed && !hasSecretParts(parsed.url)) {
    return []
  }

  const replacement = parsed ? redactedForm(parsed) : REDACTED
  const forms = parsed?.hasScheme ? [value, parsed.url.href] : [value]
  // A JSON log line escapes a URL once, and twice when it was already JSON
  // inside the message (a %j or %o argument, or stringified text).
  const escaped = forms.flatMap((form) => [
    jsonEscape(form),
    jsonEscape(jsonEscape(form)),
  ])
  return [...new Set([...forms, ...escaped])].map((form) => ({
    form,
    replacement,
  }))
}

const buildReplacements = (urls: readonly string[]): Replacement[] =>
  urls
    .map((url) => url.trim())
    .filter(Boolean)
    .flatMap(replacementsFor)
    .sort((a, b) => b.form.length - a.form.length)

const applyReplacements = (text: string, replacements: Replacement[]) =>
  replacements.reduce(
    (redacted, { form, replacement }) => redacted.split(form).join(replacement),
    text,
  )

/**
 * Replaces each of `urls` wherever it appears in `text` with its scheme and
 * host, dropping the user info, path and query.
 */
export const redactUrls = (text: string, urls: readonly string[]): string =>
  applyReplacements(text, buildReplacements(urls))

let configured: { key: string; replacements: Replacement[] } | undefined

/**
 * `redactUrls` for the endpoint URLs this process is configured with.
 */
export const redactConfiguredUrls = (text: string): string => {
  const urls = CREDENTIAL_URL_VARIABLES.map((name) => process.env[name] ?? '')
  const key = urls.join('\n')
  if (configured?.key !== key) {
    configured = { key, replacements: buildReplacements(urls) }
  }
  return applyReplacements(text, configured.replacements)
}

/**
 * Short host/database label for a database URL, without the user info.
 */
export const redactDatabaseUrl = (url: string): string => {
  const parsed = tryParse(url)
  if (!parsed) {
    return '<unparseable DATABASE_URL>'
  }
  return `${parsed.hostname}:${parsed.port}${parsed.pathname}`
}

/**
 * viem's summary and the node's reason, leaving out the lines of the full
 * message that list the request URL and body. `details` still quotes the URL
 * when Node's fetch refused it (user info, or no scheme), so this is not
 * redaction on its own.
 */
export const describeViemError = (error: unknown): string => {
  if (error instanceof BaseError) {
    return [error.shortMessage, error.details].filter(Boolean).join(' ')
  }
  return error instanceof Error ? error.message : String(error)
}
