import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from '@jest/globals'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Log } from 'debug-level'
import { createPublicClient, http as viemHttp } from 'viem'
import { createLogger } from '../../src/infrastructure/drivers/logger.js'
import { usdcChainGuard } from '../../src/infrastructure/services/paymentManager/usdcChainGuard.js'
import { slackNotifier } from '../../src/infrastructure/services/slack/index.js'
import { describeViemError } from '../../src/shared/utils/redactUrls.js'
import { config } from '../../src/config.js'

const KEY = 'fake-provider-key-7f3a9c'

// Answers every JSON-RPC call the way a provider answers a rejected key.
const requestedPaths: string[] = []
const provider = http.createServer((req, res) => {
  requestedPaths.push(req.url ?? '')
  res.writeHead(401, { 'Content-Type': 'application/json' })
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32001, message: 'invalid api key' },
    }),
  )
})

let host: string
let endpoint: string

// What debug-level hands its output stream, one entry per log line.
const captureLogLines = () => {
  const lines: string[] = []
  jest.spyOn(Log.prototype, 'render').mockImplementation((str: string) => {
    lines.push(str)
    return str
  })
  return lines
}

const viemErrorFrom = async (url: string): Promise<Error> => {
  const client = createPublicClient({
    transport: viemHttp(url, { retryCount: 0 }),
  })
  return client.getChainId().then(
    () => {
      throw new Error('expected the endpoint to refuse the request')
    },
    (error: Error) => error,
  )
}

describe('configured endpoint URLs', () => {
  const originalEndpoint = process.env.ETH_CHAIN_ENDPOINT
  const originalEthereum = { ...config.ethereum }
  const originalWebhook = config.slack.webhookUrl

  beforeAll(async () => {
    await new Promise<void>((resolve) =>
      provider.listen(0, '127.0.0.1', resolve),
    )
    const { port } = provider.address() as AddressInfo
    host = `127.0.0.1:${port}`
    endpoint = `http://${host}/v2/${KEY}`
  })

  afterAll(async () => {
    await new Promise((resolve) => provider.close(resolve))
  })

  beforeEach(() => {
    requestedPaths.length = 0
    process.env.ETH_CHAIN_ENDPOINT = endpoint
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (originalEndpoint === undefined) delete process.env.ETH_CHAIN_ENDPOINT
    else process.env.ETH_CHAIN_ENDPOINT = originalEndpoint
    Object.assign(config.ethereum, originalEthereum)
    config.slack.webhookUrl = originalWebhook
    usdcChainGuard._reset()
  })

  it('logs a failed chain id read with the host but not the key', async () => {
    config.ethereum.rpcUrl = endpoint
    config.ethereum.chainId = 1
    config.ethereum.usdcReceiverAddress =
      '0x1111111111111111111111111111111111111111'
    config.ethereum.usdcTokenAddress =
      '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
    usdcChainGuard._reset()
    const lines = captureLogLines()

    await expect(usdcChainGuard.verify()).resolves.toEqual({
      state: 'unverified',
    })

    expect(requestedPaths).toContain(`/v2/${KEY}`)
    const output = lines.join('\n')
    expect(output).toContain('Could not read the Ethereum chain id')
    expect(output).toContain('HTTP request failed')
    expect(output).toContain(`http://${host}/[redacted]`)
    expect(output).not.toContain(KEY)
  })

  it('redacts a viem error logged whole, without changing the error', async () => {
    const error = await viemErrorFrom(endpoint)
    const cause = await viemErrorFrom(endpoint)
    const message = error.message
    expect(message).toContain(KEY)
    const lines = captureLogLines()
    const logger = createLogger('test:redaction')

    logger.error(error)
    logger.error('Poll failed', { error, nested: { cause: error } })
    logger.warn('Retrying %s', endpoint)
    logger.error(
      Object.assign(new Error('Wrapped'), { cause }),
      'Wrapped failure',
    )

    expect(lines).toHaveLength(4)
    for (const line of lines) {
      expect(line).toContain(host)
      expect(line).not.toContain(KEY)
    }
    expect(error.message).toBe(message)
    expect((error as Error & { url: string }).url).toBe(endpoint)
  })

  it('redacts a key that JSON escapes, in every way the logger formats it', () => {
    const logger = createLogger('test:redaction')
    for (const key of [`${KEY}"x`, `${KEY}\\x`]) {
      const url = `http://${host}/v2/${key}`
      process.env.ETH_CHAIN_ENDPOINT = url
      const lines = captureLogLines()

      logger.error(new Error(`URL: ${url}`))
      logger.error('Poll failed', { url })
      logger.warn('Retrying %s', url)
      logger.error('Poll failed %j', { url })
      logger.error('Poll failed %o', { url })
      logger.error(`Poll failed ${JSON.stringify({ url })}`)

      expect(lines).toHaveLength(6)
      for (const line of lines) {
        expect(line).toContain(host)
        expect(line).not.toContain(KEY)
      }
      jest.restoreAllMocks()
    }
  })

  it('describes a viem error by its summary and the node reason', async () => {
    const error = await viemErrorFrom(endpoint)

    expect(describeViemError(error)).toBe(
      'HTTP request failed. {"code":-32001,"message":"invalid api key"}',
    )
  })

  it('redacts the URL from a Slack alert', async () => {
    // Node's fetch refuses a URL with user info, and its error quotes the URL.
    const withUserInfo = `http://user:${KEY}@${host}/v2/${KEY}`
    process.env.ETH_CHAIN_ENDPOINT = withUserInfo
    const error = await viemErrorFrom(withUserInfo)
    expect(String((error as Error & { details: string }).details)).toContain(
      KEY,
    )
    config.slack.webhookUrl = 'https://hooks.slack.example/T/B/XYZ'
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok'))

    await expect(
      slackNotifier.send({
        title: 'Payment watcher cannot read payment events',
        details: error.message,
      }),
    ).resolves.toBe(true)

    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body)) as {
      text: string
    }
    expect(body.text).toContain(`http://${host}/[redacted]`)
    expect(body.text).not.toContain(KEY)
  })
})
