import { describe, it, expect, afterEach } from '@jest/globals'
import {
  describeViemError,
  redactConfiguredUrls,
  redactDatabaseUrl,
  redactUrls,
} from '../../../src/shared/utils/redactUrls.js'

describe('redactDatabaseUrl', () => {
  it('keeps the host, port and database and drops the user info', () => {
    expect(
      redactDatabaseUrl(
        'postgres://app:fake-password@db.example.org:5432/autodrive',
      ),
    ).toBe('db.example.org:5432/autodrive')
  })

  it('says so when the URL cannot be parsed', () => {
    expect(redactDatabaseUrl('not a url')).toBe('<unparseable DATABASE_URL>')
  })
})

describe('describeViemError', () => {
  it('uses the message of any other error', () => {
    expect(describeViemError(new Error('connect ECONNREFUSED'))).toBe(
      'connect ECONNREFUSED',
    )
    expect(describeViemError('plain text')).toBe('plain text')
  })
})

describe('redactUrls', () => {
  it('keeps the scheme and host of a URL inside a longer string', () => {
    const url = 'https://eth.example.org/v2/fake-key-123'
    const text = `HTTP request failed.\n\nStatus: 401\nURL: ${url}\nRequest body: {"method":"eth_chainId"}`

    expect(redactUrls(text, [url])).toBe(
      'HTTP request failed.\n\nStatus: 401\nURL: https://eth.example.org/[redacted]\nRequest body: {"method":"eth_chainId"}',
    )
  })

  it('removes a key carried in the query', () => {
    const url =
      'https://rpc.example.org/ogrpc?network=ethereum&dkey=fake-key-123'

    expect(redactUrls(`calling ${url} failed`, [url])).toBe(
      'calling https://rpc.example.org/[redacted] failed',
    )
  })

  it('removes the user info and keeps the port', () => {
    const url = 'postgres://app:fake-password@db.example.org:5432/autodrive'

    const redacted = redactUrls(`connect ${url}`, [url])

    expect(redacted).toBe('connect postgres://db.example.org:5432/[redacted]')
    expect(redacted).not.toContain('app:')
  })

  it('redacts a URL given without a scheme', () => {
    const url = 'eth.example.org/v2/fake-key-123'

    expect(redactUrls(`Failed to parse URL from ${url}`, [url])).toBe(
      'Failed to parse URL from eth.example.org/[redacted]',
    )
  })

  it('redacts every occurrence, and the normalised and JSON-escaped forms', () => {
    const url = 'https://ETH.example.org/v2/fake"key'
    const text = [
      url,
      new URL(url).href,
      JSON.stringify({ url }),
      JSON.stringify(JSON.stringify({ url })),
      `again ${url}`,
    ].join(' | ')

    const redacted = redactUrls(text, [url])

    expect(redacted).not.toContain('fake')
    expect(redacted.split('eth.example.org/[redacted]')).toHaveLength(6)
  })

  it('redacts a URL with a backslash, escaped once or twice', () => {
    const url = 'https://eth.example.org/v2/fake\\key'
    const text = [
      url,
      JSON.stringify({ url }),
      JSON.stringify(JSON.stringify({ url })),
    ].join(' | ')

    expect(redactUrls(text, [url])).not.toContain('fake')
  })

  it('leaves a URL with nothing to hide as it is', () => {
    const text = 'Substrate RPC connected: ws://localhost:9944'

    expect(redactUrls(text, ['ws://localhost:9944'])).toBe(text)
    expect(redactUrls(text, ['https://other.example.org/'])).toBe(text)
  })

  it('handles two URLs that share a prefix', () => {
    const short = 'https://rpc.example.org/v2/fake-key'
    const long = `${short}/extra`

    expect(redactUrls(`${long} and ${short}`, [short, long])).toBe(
      'https://rpc.example.org/[redacted] and https://rpc.example.org/[redacted]',
    )
  })

  it('ignores blank values', () => {
    expect(redactUrls('nothing to do', ['', '  '])).toBe('nothing to do')
  })
})

describe('redactConfiguredUrls', () => {
  const original = {
    ETH_CHAIN_ENDPOINT: process.env.ETH_CHAIN_ENDPOINT,
    RABBITMQ_URL: process.env.RABBITMQ_URL,
  }

  afterEach(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('redacts the endpoints in the environment, and follows changes to them', () => {
    process.env.ETH_CHAIN_ENDPOINT = 'https://eth.example.org/v2/first-key\n'
    process.env.RABBITMQ_URL = 'amqp://guest:fake-password@rabbit.example.org'

    expect(
      redactConfiguredUrls(
        'https://eth.example.org/v2/first-key amqp://guest:fake-password@rabbit.example.org',
      ),
    ).toBe(
      'https://eth.example.org/[redacted] amqp://rabbit.example.org/[redacted]',
    )

    process.env.ETH_CHAIN_ENDPOINT = 'https://eth.example.org/v2/second-key'

    expect(redactConfiguredUrls('https://eth.example.org/v2/second-key')).toBe(
      'https://eth.example.org/[redacted]',
    )
  })
})
