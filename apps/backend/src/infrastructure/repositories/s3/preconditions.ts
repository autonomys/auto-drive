/**
 * Conditional-request (precondition) handling for the S3 layer.
 *
 * The write path decides preconditions inside the statement that writes the
 * mapping, not before it: a check followed by a write lets two clients that both
 * hold the same ETag succeed, which is the case `If-Match` exists to prevent.
 * The read path compares against the ETag and Last-Modified the read already
 * resolved, and answers 304 without a body.
 *
 * Everything here is pure so the decisions can be tested without a database.
 */

/** The parsed form of an `If-Match` / `If-None-Match` header. */
export type EntityTagCondition = '*' | string[]

/** Preconditions that gate a write (PUT, DELETE, CopyObject destination). */
export type WritePreconditions = {
  /** `If-Match`: the current entity tag must be one of these, or `*` for "exists". */
  ifMatch?: EntityTagCondition
  /** `If-None-Match`: the current entity tag must be none of these, or `*` for "absent". */
  ifNoneMatch?: EntityTagCondition
  /** `If-Unmodified-Since`: the object must not have changed since this instant. */
  ifUnmodifiedSince?: Date
}

/** Preconditions that gate a read (GET, HEAD). */
export type ReadPreconditions = WritePreconditions & {
  /** `If-Modified-Since`: answer 304 when the object has not changed since this instant. */
  ifModifiedSince?: Date
}

/**
 * Parse an entity-tag header into `*` or a list of unquoted tags.
 *
 * Returns `undefined` for a header that names nothing (empty, only separators),
 * so a malformed header is ignored rather than treated as "matches nothing" —
 * RFC 7232 requires a malformed conditional header to be ignored, and treating
 * it as a failed precondition would break clients over a typo.
 *
 * Weak tags (`W/"…"`) are kept as their tag: the caller decides what they mean.
 * For a write, RFC 7232 §2.3.2 says a weak tag never satisfies `If-Match`, so
 * `buildWritePreconditionClause` receives only strong tags.
 */
export const parseEntityTagHeader = (
  header: string | undefined,
  { strongOnly = false }: { strongOnly?: boolean } = {},
): EntityTagCondition | undefined => {
  if (typeof header !== 'string') return undefined
  const value = header.trim()
  if (value === '*') return '*'

  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  // A header that names nothing at all is malformed and ignored (RFC 7232),
  // which is different from one whose tags no strong comparison can use.
  if (parts.length === 0) return undefined

  const strongParts = parts.filter((part) => !(strongOnly && /^W\//i.test(part)))
  const tags = strongParts
    .map((part) => part.replace(/^W\//i, '').replace(/^"(.*)"$/, '$1'))
    .filter((part) => part.length > 0)

  if (tags.length > 0) return tags
  // A header that named tags but no tag a strong comparison can use (`If-Match`
  // made only of weak tags) is PRESENT and unsatisfiable, not absent: returning
  // undefined here would make the request unconditional, which is the opposite
  // of what the client asked for (RFC 7232 §2.3.2). An empty list carries that.
  return []
}

/**
 * Parse an HTTP-date header. Returns `undefined` for anything unparseable so the
 * header is ignored, per RFC 7232.
 */
export const parseHttpDate = (header: string | undefined): Date | undefined => {
  if (typeof header !== 'string' || header.trim() === '') return undefined
  const parsed = new Date(header)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

/** Whether any precondition at all was supplied; used to skip the extra work. */
export const hasWritePreconditions = (
  preconditions: WritePreconditions | undefined,
): preconditions is WritePreconditions =>
  preconditions !== undefined &&
  (preconditions.ifMatch !== undefined ||
    preconditions.ifNoneMatch !== undefined ||
    preconditions.ifUnmodifiedSince !== undefined)

export type PreconditionClause = {
  /** SQL predicate for `ON CONFLICT … DO UPDATE … WHERE`, or `undefined` when none applies. */
  sql: string | undefined
  /** Values for the placeholders the predicate introduces, in order. */
  values: unknown[]
}

/**
 * Build the predicate that decides whether a conditional write may replace the
 * row that is already there.
 *
 * Evaluated against the EXISTING row inside `ON CONFLICT … DO UPDATE … WHERE`:
 * when the predicate is false PostgreSQL updates nothing and returns no row,
 * which the caller reports as 412. The current entity tag is `md5` for objects
 * stored since ETags were introduced and the content CID for the legacy ones
 * (the same rule GET/HEAD use), hence the `COALESCE`.
 *
 * RFC 7232 §6 ordering: `If-Match` wins over `If-Unmodified-Since`, and
 * `If-None-Match` is evaluated after `If-Match`; both must pass when both are
 * present.
 */
export const buildWritePreconditionClause = (
  preconditions: WritePreconditions,
  firstParamIndex: number,
): PreconditionClause => {
  const clauses: string[] = []
  const values: unknown[] = []
  let nextParam = firstParamIndex

  const addParam = (value: unknown): string => {
    values.push(value)
    return `$${nextParam++}`
  }

  // A soft-deleted row is a tombstone: the key does not exist (that is how
  // findByKey and every read treat it), so the predicate must not see its ETag,
  // and a create-only write must be allowed to replace it.
  const rowIsDeleted = 'object_mappings.deleted_at IS NOT NULL'
  const rowIsLive = 'object_mappings.deleted_at IS NULL'
  const storedEntityTag =
    'COALESCE(object_mappings.md5, object_mappings.cid)'

  if (preconditions.ifMatch !== undefined) {
    if (preconditions.ifMatch === '*') {
      clauses.push(rowIsLive)
    } else if (preconditions.ifMatch.length === 0) {
      // Present, but no tag can satisfy a strong comparison.
      clauses.push('FALSE')
    } else {
      const param = addParam(preconditions.ifMatch)
      clauses.push(`(${rowIsLive} AND ${storedEntityTag} = ANY(${param}::text[]))`)
    }
  } else if (preconditions.ifUnmodifiedSince !== undefined) {
    const param = addParam(preconditions.ifUnmodifiedSince.toISOString())
    // Compared against the time the read publishes as Last-Modified (the
    // current version's created_at, falling back to the mapping's), and at
    // HTTP-date resolution: an object written in the same second as the header
    // must not look modified.
    clauses.push(
      'date_trunc(\'second\', COALESCE((SELECT version.created_at FROM "S3".object_versions version' +
        ' WHERE version.owner_oauth_provider = object_mappings.owner_oauth_provider' +
        ' AND version.owner_oauth_user_id = object_mappings.owner_oauth_user_id' +
        ' AND version.bucket = object_mappings.bucket' +
        ' AND version."key" = object_mappings."key"' +
        ' AND version.cid = object_mappings.cid' +
        ` ORDER BY version.created_at DESC LIMIT 1), object_mappings.updated_at)) <= ${param}::timestamptz`,
    )
  }

  if (preconditions.ifNoneMatch !== undefined) {
    if (preconditions.ifNoneMatch === '*') {
      // "Create only if absent": a tombstone is absent, so it may be replaced.
      clauses.push(rowIsDeleted)
    } else if (preconditions.ifNoneMatch.length === 0) {
      clauses.push('TRUE')
    } else {
      const param = addParam(preconditions.ifNoneMatch)
      clauses.push(`(${rowIsDeleted} OR NOT (${storedEntityTag} = ANY(${param}::text[])))`)
    }
  }

  return {
    sql: clauses.length > 0 ? clauses.join(' AND ') : undefined,
    values,
  }
}

/**
 * Evaluate write preconditions against the row as it is now, before any work is
 * done. This is the cheap answer: a doomed `If-None-Match: *` PUT is refused
 * here instead of uploading its body first and being refused at the write.
 *
 * It is NOT the guarantee. `buildWritePreconditionClause` decides again inside
 * the statement that writes, which is what makes two concurrent clients correct;
 * this check only keeps the common rejection cheap.
 *
 * `current === null` means the key has no row: `If-None-Match: *` then holds,
 * `If-Match` (including `*`) does not, and `If-Unmodified-Since` does not apply
 * (RFC 7232 §3.4: it is ignored for a resource that does not exist).
 */
export const evaluateWritePreconditions = (
  preconditions: WritePreconditions | undefined,
  current: { entityTag: string | undefined; lastModified: Date } | null,
): 'proceed' | 'failed' => {
  if (preconditions === undefined) return 'proceed'

  if (preconditions.ifMatch !== undefined) {
    if (current === null) return 'failed'
    if (preconditions.ifMatch !== '*') {
      const tag = current.entityTag
      // An empty list is a present-but-unsatisfiable condition (weak-only tags).
      if (
        preconditions.ifMatch.length === 0 ||
        tag === undefined ||
        !preconditions.ifMatch.includes(tag)
      ) {
        return 'failed'
      }
    }
  } else if (preconditions.ifUnmodifiedSince !== undefined && current !== null) {
    if (current.lastModified.getTime() > preconditions.ifUnmodifiedSince.getTime()) {
      return 'failed'
    }
  }

  if (preconditions.ifNoneMatch !== undefined) {
    if (preconditions.ifNoneMatch === '*') {
      if (current !== null) return 'failed'
    } else if (preconditions.ifNoneMatch.length > 0) {
      const tag = current?.entityTag
      if (tag !== undefined && preconditions.ifNoneMatch.includes(tag)) {
        return 'failed'
      }
    }
  }

  return 'proceed'
}

/** The outcome of evaluating read preconditions against a resolved object. */
export type ReadPreconditionOutcome =
  | { kind: 'proceed' }
  | { kind: 'not-modified' }
  | { kind: 'precondition-failed' }

/**
 * Evaluate `If-Match`, `If-None-Match`, `If-Modified-Since` and
 * `If-Unmodified-Since` for a read of an object whose entity tag and
 * modification time are already known.
 *
 * A legacy object has no `md5`, and GET/HEAD answer its CID as the entity tag;
 * `currentEntityTag` must therefore already be the tag the response would carry,
 * so a client that echoes back what it was given gets a match.
 */
export const evaluateReadPreconditions = (
  preconditions: ReadPreconditions | undefined,
  current: { entityTag: string | undefined; lastModified: Date },
): ReadPreconditionOutcome => {
  if (preconditions === undefined) return { kind: 'proceed' }

  const matches = (condition: EntityTagCondition): boolean => {
    if (condition === '*') return true
    return current.entityTag !== undefined && condition.includes(current.entityTag)
  }

  if (preconditions.ifMatch !== undefined) {
    if (!matches(preconditions.ifMatch)) return { kind: 'precondition-failed' }
  } else if (preconditions.ifUnmodifiedSince !== undefined) {
    if (current.lastModified.getTime() > preconditions.ifUnmodifiedSince.getTime()) {
      return { kind: 'precondition-failed' }
    }
  }

  if (preconditions.ifNoneMatch !== undefined) {
    if (matches(preconditions.ifNoneMatch)) return { kind: 'not-modified' }
  } else if (preconditions.ifModifiedSince !== undefined) {
    // HTTP-dates have one-second resolution: truncate before comparing, or an
    // object written in the same second as the header always looks modified.
    const lastModifiedSeconds = Math.floor(current.lastModified.getTime() / 1000)
    const sinceSeconds = Math.floor(preconditions.ifModifiedSince.getTime() / 1000)
    if (lastModifiedSeconds <= sinceSeconds) return { kind: 'not-modified' }
  }

  return { kind: 'proceed' }
}
