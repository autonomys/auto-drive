# Authentication Service

The auth service is a microservice responsible for user authentication, authorization, and session management. It provides multi-provider OAuth support, custom JWT authentication, API key management, and user/organization management.

## Production deployment

This service runs on AWS Lambda (`auto-drive-auth-v2`, `us-east-2`, `nodejs24.x`). Infrastructure is managed by Terraform in the `infra` repo under `resources/terraform/auto-drive-production/auth.tf`. Code deployments are done separately from infrastructure changes.

### Deploying a new code version

```bash
# 1. Build the Lambda bundle
yarn workspace auth lambda:build
# Output: apps/auth/build/index.js

# 2. Package it
zip -j apps/auth/build/index.zip apps/auth/build/index.js

# 3. Deploy to AWS
aws lambda update-function-code \
  --function-name auto-drive-auth-v2 \
  --zip-file fileb://apps/auth/build/index.zip \
  --region us-east-2
```

Set any environment variable a new version needs before deploying it: in Terraform for production, and in the auth secrets for staging. Google, Discord and GitHub sign-in need `SESSION_EXCHANGE_SECRET`, `GOOGLE_AUTH_CLIENT_ID`, `DISCORD_AUTH_CLIENT_ID`, `GITHUB_AUTH_CLIENT_ID` and `GITHUB_AUTH_CLIENT_SECRET`, each with the web app's value for that environment. Without them, that provider's sign-ins are refused, admins' included.

### Infrastructure changes

Lambda configuration (runtime, memory, env vars, IAM, API Gateway) is managed in Terraform. See `resources/terraform/auto-drive-production/auth.tf` in the `infra` repo.

**CORS in production is set in Terraform, not in this repo.** The auth API Gateway answers CORS itself (`cors_configuration`) and ignores the CORS headers the Lambda sends, so `CORS_ALLOWED_ORIGINS` changes nothing there. To change which browser origins may call auth, edit `auth_cors_allowed_origins` in `auth.tf` (currently `*`) and apply Terraform. It is comma-separated and sets both the gateway and the Lambda's `CORS_ALLOWED_ORIGINS`. If it becomes a list, every browser origin that calls auth (the explorer and any partner web app) must be on it.

> **Cutover note:** During the v1→v2 migration, the old `auto-drive-auth` Lambda continues to serve traffic. Once v2 is validated in production, update `AUTH_SERVICE_URL` in the backend and frontend configs to point to the new API Gateway URL (available as the `auth_api_gateway_url` Terraform output), then decommission the old Lambda and its us-east-1 API Gateway.

### Authentication Providers

The service supports multiple authentication providers.

Google, Discord and GitHub tokens are accepted only at `POST /users/@me/accessToken`, and only from the web app's server, which sends the secret it shares with this service (`SESSION_EXCHANGE_SECRET`) in the `X-Session-Exchange-Secret` header. Anywhere else, or without the secret, they get 401. They must also have been issued to the web app's OAuth client for that provider (`GOOGLE_AUTH_CLIENT_ID`, `DISCORD_AUTH_CLIENT_ID`, `GITHUB_AUTH_CLIENT_ID`): a token issued to any other client gets 401, and so does every token of a provider whose client is not set. After signing in, clients use the session token (`custom-jwt`); programs use an API key.

### 1. **Google OAuth**

- Uses Google OAuth2 API
- Checks via `https://oauth2.googleapis.com/tokeninfo` that the access token's `aud` is `GOOGLE_AUTH_CLIENT_ID`
- Reads the user from `https://www.googleapis.com/oauth2/v1/userinfo`
- Extracts user email as username and profile picture as avatar

### 2. **Discord OAuth**

- Uses Discord API
- Validates access tokens via `https://discord.com/api/v10/oauth2/@me`, whose `application.id` must be `DISCORD_AUTH_CLIENT_ID`
- Fetches username and avatar from the same response, which needs the `identify` scope

### 3. **GitHub OAuth**

- Uses GitHub API
- Validates access tokens via `POST https://api.github.com/applications/{GITHUB_AUTH_CLIENT_ID}/token`, with the client's ID and secret; anything but 200 is refused
- Each request to Google, Discord or GitHub times out after 5 seconds
- Uses GitHub login as username and avatar URL from profile

### 4. **Web3 Wallet (SIWE)**

- Ethereum wallet authentication using Sign-In with Ethereum
- Validates signed messages using the `siwe` library
- Messages carry a one-time nonce from `POST /users/web3/nonce` and must be issued for an origin in `WEB3_AUTH_ALLOWED_ORIGINS` or a partner origin (`users.partner_origins`)
- Chain ID: partner origins accept 870 (mainnet) only. The `WEB3_AUTH_ALLOWED_ORIGINS` origins accept 870 and 490000 while explorer tabs opened before the explorer moved to 870 age out; a follow-up removes 490000 about a week after the explorer deploys
- A partner origin accepts only the partner organization's end users, removed ones included, and an end user may sign in only for their own partner's origins: the explorer and every other origin refuse them. See [End users](#end-users)
- Statement: a partner origin accepts exactly "Sign in to Auto Drive.". The `WEB3_AUTH_ALLOWED_ORIGINS` origins refuse the enrolment statement ("Enrol as a partner end user on Auto Drive.") and accept any other for now. So an enrolment proof is never exchanged for a session, and a sign-in message is never an enrolment proof
- The signature is checked first. A refused sign-in answers 401 with a `reason` as well as the `error`: `nonce_expired` (unknown, expired or already used; sign in again with a fresh nonce), `chain_not_allowed`, `origin_not_allowed` (an origin on neither list, or an end user at the explorer), `not_enrolled` (a partner origin, and the address isn't one of that partner's end users, whoever else's it may be), `account_closed` (one of that partner's end users who closed their account and hasn't been enrolled again) or `statement_not_allowed`. An expired message gets `nonce_expired` when its signature verifies as of its `issuedAt`. A signature that doesn't verify, a `domain` other than the `uri`'s host and an `address` other than the message's get the 401 without a reason. A refused sign-in doesn't use up its nonce
- Uses wallet address as both user ID and username

### 5. **API Key Authentication**

- Allows users to create API keys for programmatic access
- Keys are validated against the database
- Used for server-to-server authentication
- 401 means the key was refused. If the database can't be reached to check it, the answer is 503 and the request can be sent again; session tokens (Custom JWT) work the same way
- Organization keys can be limited to scopes (`files`, `end_user_enrollment`, `end_user_removal`, `usage`), stored in `users.api_keys.scopes` as a sorted, comma-separated list. NULL means full access, which every personal key and every key from before scopes has. The backend enforces them: see [API key scopes](#api-key-scopes)

### 6. **Custom JWT**

- Internal JWT authentication system
- Used for authenticated sessions after OAuth login
- Supports access tokens (1 hour expiry) and refresh tokens (7 days expiry)
- Includes Hasura-compatible claims for GraphQL authorization

## Configuration

Environment variables:

- `AUTH_PORT`: Server port (default: 3000)
- `LOG_LEVEL`: Logging level (default: info)
- `DATABASE_URL`: PostgreSQL connection string
- `CORS_ALLOWED_ORIGINS`: Comma-separated list of allowed origins, matched without trailing slashes and ignoring case. A single origin is always sent, and `*` anywhere in the list allows every origin; with several, a request's `Origin` is sent back when it is one of them. Behind API Gateway, as in production, the gateway's CORS settings apply instead: see [Infrastructure changes](#infrastructure-changes)
- `JWT_SECRET`: Base64-encoded JWT secret
- `JWT_SECRET_ALGORITHM`: JWT algorithm (default: RS256)
- `API_SECRET`: Secret for admin API authentication
- `SESSION_EXCHANGE_SECRET`: Secret shared with the web app's server, for exchanging Google, Discord and GitHub tokens for a session. Set the same value in the web app, where it is a server-side variable and must never get a `NEXT_PUBLIC_` name. Use a value of its own, not `API_SECRET`'s. When it is not set, the service logs a warning at startup and refuses those sign-ins; wallet sign-in, API keys and existing sessions don't need it
- `GOOGLE_AUTH_CLIENT_ID`, `DISCORD_AUTH_CLIENT_ID`, `GITHUB_AUTH_CLIENT_ID`: The web app's OAuth client IDs, the same values as in the web app. Each environment (production, staging, local) has its own. Sign-in with a provider whose ID is not set is refused, and the service logs a warning at startup
- `GITHUB_AUTH_CLIENT_SECRET`: The GitHub client's secret, the same value as in the web app. GitHub tokens are checked with it; unset, GitHub sign-in is refused. To rotate it, set the new secret in both the web app and here before deleting the old one on GitHub. `Failed to check token: 401` in the log means GitHub refused the client ID or secret; 404 means it doesn't know the token
- `REVOKE_TOKEN_EMITTED_BEFORE_IN_SECONDS`: Tokens issued before this time are revoked (0 = disabled)
- `WEB3_AUTH_ALLOWED_ORIGINS`: Comma-separated frontend origins that wallet sign-in messages may be issued for (default: `https://explorer.ai3.storage`)

## Hasura Integration

The custom JWT tokens include Hasura-compatible claims in the `https://hasura.io/jwt/claims` field:

```json
{
  "x-hasura-default-role": "user" | "app-admin" | "partner_end_user",
  "x-hasura-allowed-roles": ["user"] | ["app-admin", "user"] | ["partner_end_user"],
  "x-hasura-oauth-provider": "google",
  "x-hasura-oauth-user-id": "123456789",
  "x-hasura-organization-id": "org-uuid" | "none",
  "x-hasura-public-id": "user-uuid" | "none"
}
```

These claims are used by Hasura for row-level security and role-based access control. Partner end users get only `partner_end_user`, which has no permissions (see [End users](#end-users)).

Hasura checks only an access token's signature and expiry, so revoking a session or changing a user's access applies to GraphQL reads once their current access token expires, at most an hour after it was issued. The auth service applies such changes at once, and the backend within 60 seconds.

## Public ID Generation

User public IDs are generated using UUID v5 with a deterministic namespace:

```typescript
const input = `${oauthProvider}-${oauthUserId}`;
const publicId = v5(input, Buffer.from('public-id-user-1'));
```

This ensures the same OAuth user always gets the same public ID across service restarts.

## Docker Deployment

The service includes a Dockerfile that:

- Uses Node.js 24
- Installs build dependencies
- Exposes port 3030
- Includes health check endpoint

## Testing

The service includes Jest-based tests in the `__tests__` directory:

- Admin operations tests
- API key tests
- JWT tests
- User tests
- Integration tests with testcontainers

## Development

### Start development server:

```bash
yarn workspace auth dev
```

### Run migrations:

```bash
yarn workspace auth migrate up # Note: The command `migrate` is db-migrate with the migrations table set to auth_migrations
```

### Run tests:

```bash
yarn workspace auth test
```

### Build for production:

```bash
yarn workspace auth build
```

### Build Lambda function:

```bash
yarn workspace auth lambda:build
```

## API Endpoints

### User Endpoints

#### `POST /users/@me/onboard`: Onboards a new user (marks as onboarded and creates organization)

#### `POST /users/@me/accessToken`: Creates JWT session tokens for a signed-in user. A Google, Discord or GitHub token needs the `X-Session-Exchange-Secret` header, which only the web app's server can send: 401 without it. Answers 403 for any API key, personal or organization, and for a session token

#### `POST /users/@me/refreshToken`: Refreshes access token using refresh token. Answers 401 for a refresh token that is missing, expired, invalidated or not issued by this service. Partner end users get none: 403 for one issued to them earlier

#### `DELETE /users/@me/invalidateToken`: Invalidates a refresh token. Answers 400 for a token that has expired or was not issued by this service

#### `GET /users/@me`: Gets current user information with organization: `organizationId`, the user's `organizationRole` and, for partner end users, `customerReference`, `uploadQuotaBytes` and `endUserRemovedAt` (all three null for everyone else). With an API key, also the key's `apiKeyId` and `apiKeyScopes` (null for full access)

#### `GET /users/@me/apiKeys`: Lists user's API keys (without secrets)

#### `POST /users/@me/apiKeys/create`: Creates a new API key (`{ name?, expiresAt? }`). Personal keys have full access: a `scopes` attribute is refused with 400

#### `DELETE /users/@me/apiKeys/:id`: Deletes an API key

#### `POST /users/admin/add`: Adds a user to admin role. 409 for a partner end user, removed or not

#### `POST /users/admin/remove`: Removes admin role from a user

#### `GET /users/list`: Lists all users (paginated)

#### `GET /users/:publicId`: Gets user information by public ID. `organizationId` is null for a user in no organization. Answers 404 for an unknown public ID

#### `POST /users/batch`: Gets multiple users by publicIds (admin only)

### Organization Endpoints

#### `GET /organizations/:organizationId`: Gets organization information: `members` (public IDs) and `memberships` (public IDs with roles). Both leave out the organization's service user and its partner end users

The endpoints below accept only the backend's service secret (`API_SECRET`), never a user token. Membership changes have preconditions on backend data (purchased credits, unresolved payments), so they are made through the backend's `/organizations` endpoints: Auto Drive admins move users directly, organization admins invite them, the move happening when the user accepts, and organization admins and the organization's API keys enrol and remove partner end users. Each membership write takes the public ID of whoever made it as `actor` (the acting admin; for an accepted invitation, whoever sent it; for partner end users, the organization admin or the organization's service user) and is recorded in `users.organization_membership_changes`.

#### `POST /organizations`: Creates an organization (`{ name }`) and its service user, the user that owns the organization's API keys

#### `POST /organizations/batch`: Gets organizations by ID with their member count (not counting the service user or partner end users) and archive date (`{ ids }`, up to 100)

#### `GET /organizations/:organizationId/membership-changes`: Lists moves into, out of and within an organization, newest first. Partner end users' enrolments and removals are recorded but left out; `GET …/end-users` lists them

#### `POST /organizations/:organizationId/members`: Moves a user into an organization (`{ publicId, role, actor }`, `role` is `admin` or `member`). The user leaves their current organization, which is archived if no members remain. 409 for a partner end user, removed or not

#### `PUT /organizations/:organizationId/members/:publicId`: Changes a member's role (`{ role, actor }`, `role` is `admin` or `member`). 409 for a partner end user, removed or not

#### `DELETE /organizations/:organizationId/members/:publicId`: Removes a member (`{ actor }`) and restores the organization they were moved in from, or creates a new personal one. 409 for a partner end user, removed or not, who is removed through the end user endpoint

An organization's API keys belong to its service user, so they keep working whoever leaves the organization. The backend decides who may manage them, and these endpoints take no `actor`.

#### `GET /organizations/:organizationId/apiKeys`: Lists the organization's API keys (without secrets), each with its `scopes` (null for full access)

#### `POST /organizations/:organizationId/apiKeys`: Creates an API key (`{ name?, expiresAt?, scopes? }`) and returns it with its secret. `scopes` is a non-empty list of distinct scopes out of `files`, `end_user_enrollment`, `end_user_removal` and `usage`; omitted or null gives full access. An organization created before service users gets its service user here. 400 for invalid scopes, 404 for an unknown organization, 409 for an archived one

#### `DELETE /organizations/:organizationId/apiKeys/:apiKeyId`: Revokes one of the organization's API keys. 404 for any other key

### End users

Partner end users are a partner organization's customers, who never use Auto Drive themselves. Each is a wallet user (`web3-wallet`, stored under the EIP-55 checksummed address, as wallet sign-in finds it) with role `partner_end_user` in the partner's organization. Only enrollment gives that role: `admin` and `member` are the only roles the member endpoints accept, and they refuse to move an end user, change their role or remove them, whether the end user is removed or not. End users own the files they upload and are charged to the organization's account, but are not listed as members or counted in member counts.

The auth service owns them. What the partner gives for each one is kept on their membership row in `users.users_organizations`: `customer_reference` (the partner's own reference, unique within the organization), `upload_quota_bytes` (NULL to follow the account's default), `end_user_removed_at` and `end_user_closed_at`. All four are NULL for everyone else. Each enrollment and removal is one transaction in the auth database, so retries are safe. The backend decides who may manage end users (`/organizations/:organizationId/end-users`), checks what the partner sends and passes its cap, `PARTNER_MAX_END_USERS`.

End users sign in with their wallet (EIP-4361) for one of their partner's origins, by the same `POST /users/@me/accessToken` exchange as any wallet user, and only there. Sign-ins for a partner origin from anyone else are refused.

Enrolling an address needs an enrolment proof from it, unless it is already an end user of the organization who hasn't closed their account: an EIP-4361 message signed by the address (`personal_sign`, off-chain, so the key needs no funds), with the statement "Enrol as a partner end user on Auto Drive.", one of the organization's partner origins as `uri` and its host as `domain`, chain ID 870 and a nonce from `POST /users/web3/nonce`. It names the address and the organization, through its origin, but not the customer reference or quota. The signature is checked locally (`siwe` without a provider), so contract wallets (EIP-1271) aren't supported. The nonce is recorded in `users.wallet_nonces` in the enrolment's transaction, so it is used up only if the enrolment commits; a proof and each sign-in need their own nonce. The message and signature are recorded with the membership change.

Partner origins are rows of `users.partner_origins` (`origin` the primary key, `organization_id`, `created_by`, `created_at`), so each origin belongs to one organization and adding one needs no redeploy. Auto Drive admins manage them through the backend. An origin is never removed while its organization has end users, removed ones included, because they sign in only through its origins. The origin is only an identifier in the signed message and never needs to resolve.

A removed end user stays in the organization with role `partner_end_user` and `end_user_removed_at` set: they keep read-only access to their files and no longer count towards the cap. Enrolling them again clears it. A customer reference is permanent once given to an address, so it is never given to another person. When a partner organization is archived, `GET /users/@me` reports its end users as removed (`endUserRemovedAt` is the archive time), so they keep read-only access and can still sign in for its origins.

Closing their account (`/users/@me/deletion`) doesn't delete an end user's membership row, as it does a member's. When the account is anonymised, the row is kept with `end_user_closed_at` and, if it wasn't already set, `end_user_removed_at`, so the customer reference stays reserved, the address stays an end user (the explorer keeps refusing it) and the partner can enroll the same address with the same reference again, with a fresh enrolment proof, which clears both. Until then, sign-in at the partner's origin is refused with `account_closed`. Closing an account that is already closed changes nothing and records nothing.

Each end user's upload quota is a total with no time frame, counted by the backend from its usage ledger by customer reference. The backend holds the account's per-person maximum (`accounts.max_end_user_quota_bytes`, 0 until the partner's admins set it) and default (`accounts.default_end_user_quota_bytes`, NULL to follow the maximum). An end user's quota is their own if set, otherwise the default, otherwise the maximum, and never above the maximum. The backend checks a quota against the maximum before calling auth.

End users' downloads of files they uploaded (an admin ownership row, directly or through a folder) are free: recorded under their customer reference with source `end_user_free`, they don't count against the account's download allowance. Each person may download them, in a rolling 24 hours, up to `accounts.end_user_download_multiple` (3 by default, set by Auto Drive admins, 0 stops their downloads) times the bytes their upload quota counts. Past that the backend answers 429, with `Retry-After` and the body's `retryAfterSeconds` (which browsers can read cross-origin) set to the seconds until earlier downloads have left the 24 hours to make room (both left out when the ceiling is smaller than the download). Files shared with them are charged to the allowance as before.

End users are refused everywhere by default, so a route added later stays closed to them until it declares `allowPartnerEndUsers()`. Removed end users get the same as other end users, without uploads.

- Auth: the routes that take a user's credential answer an end user's session with 403, except `GET /users/@me`, `POST /users/@me/accessToken` and `GET`, `POST` and `DELETE /users/@me/deletion`. Routes that take the service secret are unaffected.
- Sessions: `POST /users/@me/accessToken` gives an end user a 1-hour access token only, with no refresh token: no cookie and no entry in `users.jwt_token_registry`. It takes only a wallet signature from them (`x-auth-provider: web3-wallet`) and answers anything else, their own access token included, with 403. When it expires, the device signs a new EIP-4361 message. `POST /users/@me/refreshToken` answers a refresh token issued to an end user earlier with 403. Closing their account ends their access token before it expires: auth refuses it at once, and the backend within 60 seconds (see Backend). Removal doesn't.
- Hasura: their access tokens carry only the role `partner_end_user`, as `x-hasura-default-role` and the one `x-hasura-allowed-roles`. It has no permissions, so every query is refused. Without a token Hasura answers as `anonymous`, as for anyone.
- Backend: `handleAuth` answers 403, and on a public route an end user's session counts as no credential, unless the route declares `allowPartnerEndUsers()`. It reads the role and removal time from `GET /users/@me` and keeps the answer for a session token for 60 seconds (API keys aren't cached), so a removal, quota change or account closure applies within a minute. Deploy auth first: the backend can't tell an end user from an auth service that leaves the role out. The routes open to end users are uploads (`/uploads`, not to removed end users) and, removed or not, `GET /objects/roots` (always their own objects, whatever `scope` asks for), `GET /objects/roots/deleted`, `GET /objects/:cid` and `/summary`, `POST /objects/:cid/delete` and `/restore`, `GET /downloads/:cid` and the async downloads under `/downloads/async`. Each acts only on what the end user owns: an upload they created, or an object they have an ownership row for, directly or through a root object that contains it. Otherwise it answers 403, and `GET /objects/:cid` and `/summary` answer as for an anonymous caller.
- S3: takes only API keys, and end users can't create one.

The membership history (`users.organization_membership_changes`) records each enrollment and re-enrollment as a move into the organization (`from_organization_id` NULL) and each removal as a move out of it (`to_organization_id` NULL), both with role `partner_end_user`. An end user never leaves the organization, so for them a move out is a removal. Two more kinds of change have `end_user_change` set: `quota_changed`, a move within the organization (both organization IDs the same), and `account_closed`, a move out whose `actor` is the end user. `upload_quota_bytes` holds the quota an enrollment or quota change gave (NULL to follow the account's default, and for every other change). `GET /organizations/:organizationId/membership-changes` leaves out every `partner_end_user` change, so for now it returns `endUserChange` and `uploadQuotaBytes` as null; they are kept for an end-user history. `actor_api_key_id` holds the organization API key that made the change, which `actor` (the organization's service user for every key) can't tell apart; it is NULL for changes made by a person, and returned as `actorApiKeyId`. `enrollment_message` and `enrollment_signature` hold the enrolment proof of an enrollment that needed one, as evidence of the end user's consent, and are NULL for every other change.

#### `POST /organizations/:organizationId/end-users`: Enrolls end users (`{ endUsers, maxEndUsers, actor, actorApiKeyId? }`) in one transaction, all or none. `endUsers` is a list of 1 to 100 `{ address, customerReference, uploadQuotaBytes, enrollmentProof }` (`uploadQuotaBytes` a positive integer or null, `enrollmentProof` `{ message, signature }`, a message of at most 1024 characters, or null), and `maxEndUsers` the most end users the organization may have that are not removed. Returns `[{ address, publicId, customerReference, uploadQuotaBytes, createdAt, removedAt, closedAt }]` in request order, each address checksummed. The body may be up to 256 KB

- Every entry needs an enrolment proof (see [End users](#end-users)), except an end user of this organization, removed or not, who hasn't closed their account; a proof on such an entry is ignored. Proofs are checked after the addresses and the organization (the last point below) and before the conflicts and the cap, in request order, using only the request, this organization's own end users and its partner origins, so the refusal a request gets never depends on whether an address has an Auto Drive user. The first refused entry answers 400 `{ error, reason, index }`, `reason` one of `enrollment_proof_missing`, `enrollment_proof_invalid` (not an EIP-4361 message, another statement, chain ID or address, a signature that isn't the address's, or a nonce another entry has), `enrollment_proof_expired` (the message expired, or its nonce is unknown, expired or used) or `enrollment_proof_origin_mismatch` (a `uri` that isn't one of this organization's partner origins, or a `domain` that isn't its host). A refused request uses up no nonce.
- A new address gets a user, created onboarded, in this organization only.
- An end user of this organization with the same customer reference and quota is returned unchanged, so a retry is safe.
- A removed end user of this organization, or one who closed their account (with a fresh proof), is enrolled again with the quota of the request, under the same customer reference only.
- 409, with one message that names neither the entry nor the reason, so enrollment can't tell whether an address has an Auto Drive user, even by batching it with an entry sure to conflict: any other user of the address (a member, a user of another organization, an end user of another organization, a wallet user who signed up); another customer reference for an end user of this organization, removed or not; a customer reference that another end user of this organization has, removed or not; another quota for an end user who isn't removed; an address or customer reference that a concurrent sign-up or enrollment took first. The reason is logged, with the entry when it is known.
- More than `maxEndUsers` end users that are not removed, counted in the transaction: 409.
- 400 for an invalid or repeated address (mixed case must be a valid checksum) or a repeated customer reference, 404 for an unknown organization, 409 for an archived one.

#### `GET /organizations/:organizationId/end-users`: Lists the organization's end users a page at a time (`?limit=1..500&offset=0..&search=`, 100 and 0 by default), removed ones included, ordered by first enrollment. `search`, at most 128 characters, keeps only those whose customer reference or address contains it, ignoring case. Returns `{ endUsers: [{ address, publicId, customerReference, uploadQuotaBytes, createdAt, removedAt, closedAt }], totalCount }`, where `createdAt` is when the membership row was created and `totalCount` counts every end user that matches, removed ones too. 404 for an unknown organization

#### `GET /organizations/:organizationId/end-users/count`: Returns `{ activeCount }`, the number of the organization's end users that are not removed, which is what `maxEndUsers` caps. Closed accounts are removed too, so they don't count. 404 for an unknown organization

#### `DELETE /organizations/:organizationId/end-users/:address`: Removes an end user (`{ actor, actorApiKeyId? }`) by setting `end_user_removed_at`. They stay in the organization and keep their files. Answers 204, also when they were already removed, which changes nothing. 400 for an invalid address, 404 if the address is not an end user of this organization

#### `PATCH /organizations/:organizationId/end-users/:address`: Sets an end user's upload quota (`{ uploadQuotaBytes, actor, actorApiKeyId? }`, `uploadQuotaBytes` a positive integer or null to follow the account's default) and records the change, in one transaction. Returns the end user. Setting the quota they have changes nothing and records nothing, so a retry is safe. 400 for an invalid body or address, 404 if the address is not an end user of this organization or is removed

Production applies the migration to Aurora DSQL as these statements, in this order, each in its own transaction:

```sql
ALTER TABLE users.users_organizations DROP CONSTRAINT users_organizations_role_check;
ALTER TABLE users.users_organizations ADD CONSTRAINT users_organizations_role_check CHECK (role IN ('admin', 'member', 'partner_end_user')) NOT VALID;
ALTER TABLE users.users_organizations ADD COLUMN customer_reference text;
ALTER TABLE users.users_organizations ADD COLUMN upload_quota_bytes bigint;
ALTER TABLE users.users_organizations ADD COLUMN end_user_removed_at timestamp;
CREATE UNIQUE INDEX ASYNC users_organizations_customer_reference_key ON users.users_organizations (organization_id, customer_reference);
ALTER TABLE users.organization_membership_changes ADD COLUMN actor_api_key_id text;
CREATE TABLE users.partner_origins (origin text PRIMARY KEY, organization_id text NOT NULL, created_by text NOT NULL, created_at timestamp NOT NULL DEFAULT NOW());
```

The `CREATE UNIQUE INDEX ASYNC` statement returns a job ID: wait for the job to finish before deploying. Deploy auth before the backend's end user routes are used.

The quota and closure migration that follows is three statements, each in its own transaction:

```sql
ALTER TABLE users.users_organizations ADD COLUMN end_user_closed_at timestamp;
ALTER TABLE users.organization_membership_changes ADD COLUMN end_user_change text;
ALTER TABLE users.organization_membership_changes ADD COLUMN upload_quota_bytes bigint;
```

The enrolment proof migration is two statements, each in its own transaction. Apply it before deploying auth:

```sql
ALTER TABLE users.organization_membership_changes ADD COLUMN enrollment_message text;
ALTER TABLE users.organization_membership_changes ADD COLUMN enrollment_signature text;
```

#### `GET /organizations/:organizationId/partner-origins`: Lists the organization's partner origins, oldest first: `[{ origin, organizationId, createdBy, createdAt }]`. 404 for an unknown organization

#### `POST /organizations/:organizationId/partner-origins`: Adds a partner origin (`{ origin, actor }`), stored lower case without a trailing slash. 400 unless it is an https origin (no path), 404 for an unknown organization, 409 if any organization has it already, if it is in `WEB3_AUTH_ALLOWED_ORIGINS` (a partner origin takes precedence, so it would lock out the explorer's wallet users) or if the organization is archived

#### `DELETE /organizations/:organizationId/partner-origins?origin=`: Removes the partner origin given in the `origin` query parameter. 400 without one, 404 if it is not an origin of this organization, 409 while the organization has end users, removed ones included

### API key scopes

An organization key with scopes can be used only on the backend routes that declare one of its scopes. Every other route that needs authentication answers it with 403, so a route without a declared scope is closed to it. Sessions and keys with full access are not affected. Public routes stay public: there, a key that may not be used counts as no credential.

| Scope | Backend routes |
| --- | --- |
| `files` | `/uploads`, `/objects`, `/downloads` and `/s3` (S3 answers 403 `AccessDenied`) |
| `usage` | `GET /accounts/@me`, `GET /accounts/:accountId/usage-report` and `GET /accounts/:accountId/usage-report/interactions` |
| `end_user_enrollment` | `POST` and `GET /organizations/:organizationId/end-users` and `PATCH /organizations/:organizationId/end-users/:address` |
| `end_user_removal` | `GET /organizations/:organizationId/end-users` and `DELETE /organizations/:organizationId/end-users/:address` |

Listing end users with either end-user scope includes what each one has uploaded in total (`uploadedBytes`), the figure their quota counts. It needs no `usage` scope: it is one lifetime figure per person, in the key's own organization.

The key a partner's backend uses day to day should hold `end_user_enrollment` but not `end_user_removal`, so a leak of it can't remove anyone.

The backend's organization API key routes refuse every API key, scoped or not.

Production applies the column to Aurora DSQL as one statement:

```sql
ALTER TABLE users.api_keys ADD COLUMN scopes text;
```

Deploy auth before the backend: an auth service from before scopes ignores `scopes` and would create a key with full access.

## Security Considerations

1. **Token Revocation**: Refresh tokens can be revoked via the token registry
2. **API Key Security**: API keys are stored securely and support soft deletion
3. **Role-Based Access**: Admin endpoints require admin role verification
4. **OAuth Validation**: All OAuth tokens are validated against provider APIs, accepted only from the web app's server at sign-in, and only when issued to the web app's OAuth client
5. **JWT Expiry**: Access tokens expire after 1 hour, refresh tokens after 7 days
