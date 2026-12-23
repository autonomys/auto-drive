import { common } from './common.js'
import { downloads } from './downloads.js'
import { objects } from './objects.js'
import { accounts } from './accounts.js'
import { uploads } from './uploads.js'
import { intents } from './intents.js'
import { organizations } from './organizations.js'

export const swagger = {
  openapi: '3.0.0',
  info: {
    title: 'Auto Drive APIs',
    version: '1.1.0',
    description: `Auto-Drive consists of multiple APIs that are used to interact with the Auto-Drive platform.

## Authentication

All requests to the Auto-Drive APIs require authentication. The following authentication methods are supported:

- API Key
- JWT Token (rarely used)

## How to use an API key?

The API key is a string that is used to authenticate requests to the Auto-Drive APIs, you can create one in the [Auto-Drive Dashboard](https://ai3.storage).

To use an API key, include it in the Authorization header with the Bearer prefix:

\`\`\`
Authorization: Bearer your-api-key
X-Auth-Provider: apikey
\`\`\`

API keys should be kept secure and not shared with unauthorized parties.

## API key scopes

An organization API key can be limited to scopes when it is created (\`POST /organizations/{organizationId}/api-keys\`). A key with scopes can be used only on the routes of its scopes; every other route that needs authentication answers it with 403. A key without scopes, and every personal key, has full access.

| Scope | Routes |
| --- | --- |
| \`files\` | \`/uploads\`, \`/objects\`, \`/downloads\` and \`/s3\`: everything the Auto Drive SDK needs to upload, download and list files |
| \`usage\` | \`GET /accounts/@me\` (the account's ID and figures), \`GET /accounts/{accountId}/usage-report\` and \`GET /accounts/{accountId}/usage-report/interactions\` |
| \`end_user_enrollment\` | \`POST\` and \`GET /organizations/{organizationId}/end-users\` and \`PATCH /organizations/{organizationId}/end-users/{address}\`: enroll and list the organization's end users, with what each has uploaded, and change their quotas |
| \`end_user_removal\` | \`GET /organizations/{organizationId}/end-users\` and \`DELETE /organizations/{organizationId}/end-users/{address}\`: list them, with what each has uploaded, and remove them. Keep it off the key your backend uses day to day, so a leak of that key can't remove anyone. |

## Partner end users

A partner end user's session can be used only on the routes below. Every other route that needs authentication answers it with 403, and public routes answer it as an anonymous caller. The S3 API takes only API keys, which end users can't create.

| Routes | Removed end users |
| --- | --- |
| \`/uploads\` | No |
| \`GET /objects/roots\` (always the end user's own objects, whatever \`scope\` asks for), \`GET /objects/roots/deleted\`, \`GET /objects/{cid}\`, \`GET /objects/{cid}/summary\`, \`POST /objects/{cid}/delete\` and \`POST /objects/{cid}/restore\` | Yes |
| \`GET /downloads/{cid}\` and the async downloads under \`/downloads/async\` | Yes |

Each acts only on what the end user owns: an upload they created, or an object they have an ownership row for (their own, shared with them or in their trash), directly or through a root object that contains it. Anything else answers 403, except \`GET /objects/{cid}\` and its summary, which answer as for an anonymous caller.

That limits what an end user's session can reach, not who can download their files: as for any upload, anyone who has a file's CID can download it from Auto Drive. Encrypt files on the device before uploading them if they must stay private.

Every upload an end user makes is recorded under the customer reference they were enrolled with, whatever \`X-Customer-Reference\` says, so the usage report shows one row per person. Each end user has a total upload quota with no time frame, counting every upload recorded under their customer reference: your key's and your members' uploads with that \`X-Customer-Reference\` too, and any made before they were enrolled. Their quota is their own if you set one, otherwise the organization's per-person default, otherwise its per-person maximum, and never more than that maximum. Your key can raise or lower one person's quota up to the maximum (\`PATCH /organizations/{organizationId}/end-users/{address}\`), so set the default below the maximum to leave room for people who need more. Removing a file doesn't give quota back. An upload that would pass the quota answers 402 with the quota in the message: a new upload once nothing is left, and completing one that is too large. An upload your key or a member makes with a person's \`X-Customer-Reference\` belongs to your organization, not to the person: it isn't among their files, and their downloads of it aren't free. To give a person a file, upload it from their device, with their session.

An end user's downloads of the files they uploaded are free: they don't use your account's download allowance, and the usage report shows them under the person's customer reference. Each person may download them, in a rolling 24 hours, up to your account's \`endUserDownloadMultiple\` (in \`GET /accounts/@me\`, 3 unless agreed otherwise) times the bytes counted against their upload quota, which covers a full restore and retries. A download past that answers 429 until earlier downloads leave the 24 hours, and \`Retry-After\` gives the seconds until then, as does the body's \`retryAfterSeconds\`, which a browser can read cross-origin. Files shared with them are charged to your download allowance, as for anyone.

Your organization's admins also set a daily upload limit, signed in (\`PUT /organizations/{organizationId}/daily-upload-limit\`): the most your account may upload in a rolling 24 hours, counting every upload charged to it. An upload that would pass it answers 402: a new upload once nothing is left, and completing one that is too large. A limit of 0 pauses every upload until it is raised. No end user can upload until it is set or switched off, and switching it off takes an explicit acknowledgement.

### Before your end users can upload

Your organization's admins make these settings, signed in. No API key can make them, so a leaked key can't raise them. Until the first and third are done, every end-user upload answers 402 with a message that names what is still missing.

1. The per-person maximum (\`PUT /organizations/{organizationId}/max-end-user-quota\`): the most any one end user may upload in total. It is 0 until set.
2. Optionally, the per-person default (\`PUT /organizations/{organizationId}/default-end-user-quota\`): the quota of everyone you enroll without one, at most the maximum. Without it, they get the maximum. At first setup, set it after the maximum and before the daily upload limit: end users can't upload until the limit is set, so none of them gets the whole maximum in between. Once the limit is set or switched off, set a default before raising the maximum, or everyone without a quota of their own gets the new maximum at once. If the maximum is still 0 then, set the default to 0 first, then raise the maximum and the default.
3. The daily upload limit (\`PUT /organizations/{organizationId}/daily-upload-limit\`), at several times your usual daily volume, or switch it off with the acknowledgement.
4. An organization API key for your backend with the \`end_user_enrollment\` scope, to enroll end users and change their quotas.

### Enrolling an end user

Enrolling a new end user needs their consent: a message signed by their address, sent with their entry. Auto Drive registers your app's origin on your organization first. The proof names it, and so does every sign-in.

1. The device gets a nonce from Auto Drive's auth API (\`POST /users/web3/nonce\`, which answers \`{ nonce, expiresAt }\`).
2. It signs an EIP-4361 message with the address's key (\`personal_sign\`, off-chain, so the key needs no tokens): your origin as \`uri\` and its host as \`domain\`, the statement "Enrol as a partner end user on Auto Drive.", chain ID 870 and the nonce.
3. It sends the address, message and signature to your backend, which enrolls them with \`enrollmentProof: { message, signature }\` on their entry (\`POST /organizations/{organizationId}/end-users\`).

Steps 1 to 3 must finish within the nonce's 10 minutes, so enroll people while they are onboarding in your app. The proof names the address and your origin only, not the customer reference or quota, which your backend sets. Retrying an enrollment that succeeded, and enrolling a removed end user again, need no proof. Someone who closed their own account (\`closedAt\` set) needs a fresh one. A refused request names the entry and the reason, and uses up none of its proofs. Your origin is only an identifier in the signed messages: it never needs to resolve, and it can stay the same if your domain changes, as long as your app holds the key. A browser wallet warns when a message's \`domain\` isn't the host of the page asking it to sign.

Give each person a pseudonymous customer reference, never personal data such as a name or an email address: it appears in usage reports and stays reserved after the person closes their account. It is permanent, so enroll a person again with the same one.

Enrolling, changing a quota and removing can each be sent again after a timeout or a 503. A 503 means the change conflicted with concurrent ones and nothing was changed.

### Signing in

The device signs in with its own key. Your backend isn't involved.

1. It gets a fresh nonce (\`POST /users/web3/nonce\`), never the one its enrollment proof used.
2. It signs an EIP-4361 message as for the proof, with the statement "Sign in to Auto Drive.": your origin as \`uri\` and its host as \`domain\`, chain ID 870 and the nonce.
3. It encodes \`{ address, message, signature }\`, with \`address\` written exactly as in the message, as an unsigned JWT (algorithm \`none\`) and sends it to \`POST /users/@me/accessToken\` on the auth API, with \`Authorization: Bearer <that JWT>\` and \`X-Auth-Provider: web3-wallet\`. The answer is \`{ accessToken }\`.
4. It calls this API with \`Authorization: Bearer <accessToken>\` and \`X-Auth-Provider: custom-jwt\`.

The access token lasts an hour. End users get no refresh token, and an access token can't be exchanged for a new one: when it expires, sign in again from step 1.

A refused sign-in answers 401 with a \`reason\` as well as the \`error\`, except when its signature doesn't verify, its \`domain\` isn't the \`uri\`'s host or its \`address\` differs from the message's: those get the 401 without one. A refused sign-in doesn't use up its nonce.

| \`reason\` | What to do |
| --- | --- |
| \`nonce_expired\` | The nonce is unknown, expired or already used, or the message has expired. Sign in again with a fresh nonce. |
| \`not_enrolled\` | The address isn't one of your end users. Enroll them first. |
| \`account_closed\` | The person closed their account. Enroll them again, with a fresh proof. |
| \`origin_not_allowed\`, \`chain_not_allowed\`, \`statement_not_allowed\` | The message is wrong: check its \`uri\`, its chain ID (870) and its statement. |

## Purchasing Storage Credits (Pay with AI3)

Third-party applications can purchase storage credits programmatically using the Intents API. The flow is:

1. **Create an account** — Register at [ai3.storage](https://ai3.storage) via Google OAuth
2. **Generate an API key** — From the dashboard, create an API key
3. **Get contract info** — \`GET /intents/contract\` returns the contract address, chain ID, and ABI
4. **Check current price** — \`GET /intents/price\` returns the current price per byte and per GB to display to the user
5. **Create an intent** — \`POST /intents\` with your API key and the purchase size in \`requestedBytes\` returns an \`intentId\` and the amount to pay, \`quotedAi3Shannons\`, with the price locked in
6. **Pay on-chain** — Call \`payIntent(intentId)\` on the contract, sending \`quotedAi3Shannons\` of AI3 as native value
7. **Submit tx hash** — \`POST /intents/:id/watch\` with the transaction hash
8. **Poll for completion** — \`GET /intents/:id\` until status is \`completed\`
9. **Upload content** — Use the Auto Drive SDK with the same API key (credits are now on the account)

**Note:** A Google-verified account is currently required to purchase credits. API keys inherit the auth provider of the account that created them, so an API key from a Google-registered account satisfies this requirement.

## Auto-Drive Services

Auto-Drive consists of two main services:

### 1. Auto-Drive API

The Storage Service handles all file operations including uploads, downloads, and object management. It provides APIs for:
- File uploads (single and multipart)
- Object metadata management
- Access control and permissions
- Account management
- Credit purchases (Pay with AI3)

### 2. Auto-Drive Download Gateway

The Auto-Drive Download Gateway is a service that allows you to download files from the Auto-Drive API. It provides APIs for:
- File downloads
- Async downloads`,
  },
  paths: {
    ...accounts.paths,
    ...uploads.paths,
    ...objects.paths,
    ...downloads.paths,
    ...intents.paths,
    ...organizations.paths,
  },
  security: [
    {
      apiKey: [],
      provider: [],
    },
  ],
  components: {
    schemas: {
      ...uploads.components.schemas,
      ...objects.components.schemas,
      ...common.components.schemas,
      ...accounts.components.schemas,
      ...downloads.components.schemas,
      ...intents.components.schemas,
      ...organizations.components.schemas,
    },
    securitySchemes: {
      apiKey: {
        type: 'apiKey',
        in: 'header',
        name: 'Authorization',
        description:
          'Bearer token for authentication. Example: Bearer <token>. Could be either an API key or a JWT token.',
      },
      provider: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Auth-Provider',
        description:
          'Used for differentiating between different auth providers. For most use cases: X-Auth-Provider: apikey',
      },
    },
  },
}
