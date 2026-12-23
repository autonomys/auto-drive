import { autoDriveServers } from './servers.js'

export const intents = {
  paths: {
    '/intents/price': {
      get: {
        summary: 'Intents - Get current storage price',
        description:
          'Returns the current price per byte (in shannons) and price per GB (in AI3), plus an estimated USD conversion when one is available. This endpoint does not require authentication.',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        security: [],
        responses: {
          '200': {
            description: 'Current price information',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    price: {
                      type: 'number',
                      description: 'Price per byte in shannons',
                    },
                    pricePerGB: {
                      type: 'number',
                      description: 'Price per GB in AI3 tokens',
                    },
                    usd: {
                      type: 'object',
                      nullable: true,
                      description:
                        'USD conversion of the price above, or null when no AI3/USD rate is available. The rate is the volume-weighted average of realized WAI3/USDC swaps over the last 30 days. It is an ESTIMATE and must not be used to settle anything: it is read from the price oracle\'s display profile, which drops the anti-manipulation guards the USDC purchase path relies on (pool depth, traded volume, window span, the newest-fill veto) AND the freshness bound the strict profile applies to the newest fill, because nothing here is charged. There is therefore no lower limit on how old the underlying trade may be beyond the 30-day window itself: read `lastTradeAt`, not `asOf`, to judge that. It also carries no quote margin. For what a USDC purchase would actually cost, create an intent. Null is uncommon but reachable — an empty window, a stalled indexer, an unreachable gateway — so clients must handle it; do not substitute zero.',
                      properties: {
                        usdPerAi3: {
                          type: 'number',
                          description: 'USD per AI3, e.g. 0.00142',
                        },
                        pricePerGBUsd: {
                          type: 'number',
                          description: 'USD to store one GB',
                        },
                        asOf: {
                          type: 'string',
                          format: 'date-time',
                          description:
                            'When the rate was read. This is a fact about us, not about the market — a fresh `asOf` says nothing about how recently the pool traded. See `lastTradeAt`.',
                        },
                        lastTradeAt: {
                          type: 'string',
                          format: 'date-time',
                          description:
                            'When the pool last traded among the fills this rate averages. May be up to 30 days before `asOf`, since the display profile accepts a single fill anywhere in its window and applies no freshness bound. This is the field to check before presenting the figure as current.',
                        },
                        stale: {
                          type: 'boolean',
                          description:
                            'The live read failed and this is the last-good rate. Usable as an estimate, but it stopped updating at `asOf`.',
                        },
                      },
                    },
                    usdUnavailableReason: {
                      type: 'string',
                      nullable: true,
                      description:
                        'Why the conversion was withheld when `usd` is null: `insufficient-samples` (the pool has not traded inside the window), `indexer-lag` or `indexer-error` (the source cannot be reasoned from), `out-of-bounds` (the derived rate failed its sanity bounds), `gateway` (the subgraph was unreachable), `misconfigured` (this deployment has no credential for it), or `internal` (our bug). Null when `usd` is present. Intended for support and dashboards rather than UI logic.',
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/intents/contract': {
      get: {
        summary: 'Intents - Get smart contract info',
        description:
          'Returns the on-chain contract address, EVM chain ID, and the minimal ABI needed to call `payIntent`. This endpoint does not require authentication. Use this to build the on-chain transaction for step 4 of the integration flow.',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        security: [],
        responses: {
          '200': {
            description: 'Contract information',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/ContractInfo',
                },
              },
            },
          },
        },
      },
    },
    '/intents': {
      post: {
        summary: 'Intents - Create a purchase intent',
        description: `Creates a PENDING intent with the current price locked in. The intent has a time-limited price-lock window (default 10 minutes) during which the price is guaranteed.

**Authentication:** Currently requires a Google-verified account. You can authenticate via:
- Google OAuth session
- API key from a Google-registered account (set \`X-Auth-Provider: apikey\`)

**Third-party integration pattern:**
1. Create an Auto Drive account via Google OAuth at https://ai3.storage
2. Generate an API key from the dashboard
3. Call \`GET /intents/contract\` to get the contract address, chain ID, and ABI
4. Call \`GET /intents/price\` to get the current price per byte and per GB
5. Call \`POST /intents\` with the API key and \`requestedBytes\` to get an \`intentId\` and the amount to pay, \`quotedAi3Shannons\`, with the price locked in
6. Have the end user call \`payIntent(intentId)\` on the contract, sending \`quotedAi3Shannons\` of AI3 as native value
7. Call \`POST /intents/:id/watch\` with the transaction hash
8. Poll \`GET /intents/:id\` until status is \`completed\`
9. Upload content via the Auto Drive SDK using the same API key`,
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['requestedBytes'],
                properties: {
                  requestedBytes: {
                    type: 'string',
                    description:
                      'How many bytes the purchase is for, as a decimal string (a JSON number is also accepted while it is a safe integer). Checked against the per-account credit cap before the intent is created, so a purchase with no headroom fails here rather than after an irreversible on-chain payment. On `ai3_native` the amount to pay is this size times the locked per-byte rate, returned as `quotedAi3Shannons`. On `usdc_eth` it is the AI3/USD rate applied to that AI3 amount, returned as `quotedTokenAmount`.',
                    example: '1073741824',
                  },
                  paymentMethod: {
                    type: 'string',
                    enum: ['ai3_native', 'usdc_eth'],
                    default: 'ai3_native',
                    description:
                      'Which asset the intent will be paid in. Omit for native AI3. With `usdc_eth` the response carries `quotedTokenAmount` — the exact USDC amount (6-decimal base units) to pay — locked for the intent\'s expiry window. An unrecognised value is rejected rather than defaulted, so a typo cannot quietly create an AI3 intent for a caller who intended to pay in USDC. `usdc_eth` is gated: it is available to admin accounts always, and to everyone else only where the deployment has enabled it (`PAY_WITH_USDC_ACTIVE`). A caller without access gets 403 `USDC_PAYMENTS_DISABLED`.',
                    example: 'usdc_eth',
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Intent created successfully',
            content: {
              'application/json': {
                schema: {
                  $ref: '#/components/schemas/Intent',
                },
              },
            },
          },
          '400': {
            description:
              '`requestedBytes` was omitted, is not a positive whole number of bytes, or is larger than the per-account maximum; or `paymentMethod` was not a recognised value',
          },
          '401': {
            description: 'Unauthorized: invalid credentials',
          },
          '403': {
            description:
              'The purchase would exceed the per-account credit cap (`CREDIT_CAP_EXCEEDED`, with the cap and current balance in `message`); or `paymentMethod` was `usdc_eth` and paying in USDC is not open to this account (`USDC_PAYMENTS_DISABLED`)',
          },
          '404': {
            description:
              'Plain-text `Not Found` from the purchase gate: no credentials, or the buyCredits feature flag is not active for this user',
          },
          '503': {
            description:
              'A server-side condition, so retry unchanged. On a `usdc_eth` intent: `PRICE_ORACLE_UNAVAILABLE` when the AI3/USD rate could not be read or failed one of its guards, `PRICE_UNSTABLE` when the market has re-priced past the window the rate is averaged over. Note there is no size-related refusal: the rate is a size-independent average, so asking for less never turns a refusal into a quote. On either payment method, also returned when the per-byte AI3 rate resolves to zero, which is a server misconfiguration rather than a market condition.',
          },
        },
      },
    },
    '/intents/{id}': {
      get: {
        summary: 'Intents - Get intent status',
        description:
          'Returns the current status of a purchase intent. Use this to poll for completion after calling `/intents/:id/watch`.',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'The intent ID returned by POST /intents',
          },
        ],
        responses: {
          '200': {
            description: 'Intent details',
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    { $ref: '#/components/schemas/Intent' },
                    {
                      type: 'object',
                      properties: {
                        refusedPayments: {
                          type: 'array',
                          description:
                            'Payments in the transaction registered with `POST /intents/:id/watch` that did not settle this intent, for example one more than 1% below the quote. No credits were added for them; contact support with the transaction hash rather than paying again. Empty unless the intent is still `pending`.',
                          items: {
                            type: 'object',
                            properties: {
                              reason: {
                                type: 'string',
                                example: 'underpaid',
                              },
                              txHash: { type: 'string' },
                              logIndex: { type: 'integer' },
                              paymentAmount: {
                                type: 'string',
                                description: 'AI3 received, in shannons',
                              },
                              tokenAmount: {
                                type: 'string',
                                description: 'USDC received, in base units',
                              },
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          '401': {
            description: 'Unauthorized',
          },
          '403': {
            description:
              'Forbidden — the intent belongs to a different user',
          },
          '404': {
            description:
              'Intent not found, or a plain-text `Not Found` from the purchase gate (see `POST /intents`)',
          },
          '410': {
            description: 'Intent has expired (price-lock window elapsed)',
          },
        },
      },
    },
    '/intents/{id}/watch': {
      post: {
        summary: 'Intents - Submit transaction hash for watching',
        description:
          'Attaches a transaction hash to a pending intent and queues on-chain confirmation watching. Call this after the user has submitted the `payIntent` transaction on-chain.',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'The intent ID',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  txHash: {
                    type: 'string',
                    pattern: '^0x[0-9a-fA-F]{64}$',
                    description:
                      'The transaction hash from the on-chain payIntent call. A 0x-prefixed 32-byte hex hash; case-insensitive on the way in and stored lower-cased.',
                  },
                },
                required: ['txHash'],
              },
            },
          },
        },
        responses: {
          '204': {
            description: 'Transaction hash accepted — watching started',
          },
          '400': {
            description: 'Missing or invalid txHash',
          },
          '401': {
            description: 'Unauthorized',
          },
          '403': {
            description: 'Forbidden — the intent belongs to a different user',
          },
          '410': {
            description: 'Intent has expired',
          },
        },
      },
    },
  },
  components: {
    schemas: {
      ContractInfo: {
        type: 'object',
        required: ['chainId', 'contractAddress', 'payIntentAbi'],
        properties: {
          chainId: {
            type: 'integer',
            description:
              'EVM chain ID where the contract is deployed (e.g. 870 for Auto-EVM Mainnet)',
          },
          contractAddress: {
            type: 'string',
            description:
              'Address of the AutoDriveCreditsReceiver contract (checksummed)',
          },
          payIntentAbi: {
            type: 'array',
            description:
              'Minimal ABI for the payIntent function — pass directly to viem/ethers/web3.js',
            items: { type: 'object' },
          },
        },
      },
      Intent: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Unique intent identifier (hex string)',
          },
          userPublicId: {
            type: 'string',
            description: 'Public ID of the intent owner',
          },
          status: {
            type: 'string',
            enum: ['pending', 'confirmed', 'completed', 'failed', 'over_cap'],
            description: 'Current intent status',
          },
          txHash: {
            type: 'string',
            description: 'On-chain transaction hash (set after /watch)',
          },
          paymentAmount: {
            type: 'string',
            description:
              'AI3 amount received, in shannons (bigint as string). Set on `ai3_native` intents once payment is confirmed; null on `usdc_eth` intents, where `tokenAmount` carries what was received instead.',
          },
          shannonsPerByte: {
            type: 'string',
            description:
              'Locked price per byte in shannons (bigint as string)',
          },
          expiresAt: {
            type: 'string',
            format: 'date-time',
            description: 'Price-lock expiry timestamp',
          },
          paymentMethod: {
            type: 'string',
            enum: ['ai3_native', 'usdc_eth'],
            description: 'Asset this intent is paid in',
          },
          quotedTokenAmount: {
            type: 'string',
            description:
              'For `usdc_eth`: the exact amount to pay, in USDC base units (6 decimals), as a bigint string. Locked until `expiresAt`. It is the AI3/USD rate applied to `quotedAi3Shannons` plus the quote margin — and the margin is the whole of the difference, because the rate is an average of realized fills that already paid the pool\'s swap fee. This purchase adds no price impact of its own; the treasury converts USDC in batches rather than swapping per intent. Null on `ai3_native`.',
          },
          quotedAi3Shannons: {
            type: 'string',
            description:
              'The AI3 amount, in shannons, that the requested size is worth. For `ai3_native` it is the amount to pay (null on older intents created without a size). For `usdc_eth` it is what `quotedTokenAmount` was quoted for: together the two are the rate the payment converts to storage at, which is why paying exactly `quotedTokenAmount` grants exactly the bytes requested. A payment more than 1% below the quote does not settle the intent, which stays open until it expires.',
          },
          tokenAmount: {
            type: 'string',
            description:
              'For `usdc_eth`: token base units actually received on-chain, set once payment is confirmed. Null on `ai3_native`.',
          },
          usdRateAtCreation: {
            type: 'string',
            description:
              'For `usdc_eth`: the raw AI3/USD rate at creation, scaled by 1e18 — a volume-weighted average of the pool\'s recent realized fills. Reporting and reconciliation only. It is short by the quote margin that `quotedTokenAmount` includes, so it is not the rate credits are granted at; that rate is the `quotedTokenAmount` / `quotedAi3Shannons` pair. Null on `ai3_native`.',
          },
        },
      },
    },
  },
}
