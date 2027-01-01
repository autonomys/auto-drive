import { describe, it, expect } from '@jest/globals'
import {
  buildWritePreconditionClause,
  evaluateReadPreconditions,
  evaluateWritePreconditions,
  parseEntityTagHeader,
  parseHttpDate,
} from '../../../src/infrastructure/repositories/s3/preconditions.js'

describe('S3 precondition parsing', () => {
  it('reads a list of quoted entity tags', () => {
    expect(parseEntityTagHeader('"aaa", "bbb"')).toEqual(['aaa', 'bbb'])
  })

  it('reads * as the wildcard', () => {
    expect(parseEntityTagHeader('*')).toBe('*')
  })

  it('drops weak tags when only a strong comparison may match', () => {
    expect(parseEntityTagHeader('W/"aaa", "bbb"', { strongOnly: true })).toEqual(['bbb'])
  })

  it('keeps a weak-only If-Match as a present, unsatisfiable condition', () => {
    expect(parseEntityTagHeader('W/"aaa"', { strongOnly: true })).toEqual([])
  })

  it('ignores an empty or unusable header', () => {
    expect(parseEntityTagHeader('')).toBeUndefined()
    expect(parseEntityTagHeader(' , ')).toBeUndefined()
  })

  it('ignores an unparseable date', () => {
    expect(parseHttpDate('not a date')).toBeUndefined()
    expect(parseHttpDate(undefined)).toBeUndefined()
  })
})

describe('S3 write precondition clause', () => {
  it('has no clause when nothing was sent', () => {
    expect(buildWritePreconditionClause({}, 9).sql).toBeUndefined()
  })

  it('allows the write for If-None-Match: * only when the row is a tombstone', () => {
    const clause = buildWritePreconditionClause({ ifNoneMatch: '*' }, 9)
    expect(clause.sql).toBe('object_mappings.deleted_at IS NOT NULL')
    expect(clause.values).toEqual([])
  })

  it('refuses every update for an If-Match with no usable tag', () => {
    const clause = buildWritePreconditionClause({ ifMatch: [] }, 9)
    expect(clause.sql).toBe('FALSE')
  })

  it('compares If-Match against a live row only', () => {
    const clause = buildWritePreconditionClause({ ifMatch: ['aaa'] }, 9)
    expect(clause.sql).toContain('object_mappings.deleted_at IS NULL AND')
  })

  it('lets If-None-Match through for a tombstone', () => {
    const clause = buildWritePreconditionClause({ ifNoneMatch: ['aaa'] }, 9)
    expect(clause.sql).toContain('object_mappings.deleted_at IS NOT NULL OR NOT (')
  })

  it('compares If-Unmodified-Since against the published Last-Modified at second resolution', () => {
    const clause = buildWritePreconditionClause(
      { ifUnmodifiedSince: new Date('2026-01-01T00:00:00Z') },
      9,
    )
    expect(clause.sql).toContain("date_trunc('second',")
    expect(clause.sql).toContain('FROM "S3".object_versions')
    expect(clause.values).toEqual(['2026-01-01T00:00:00.000Z'])
  })

  it('compares the current entity tag for a list of tags', () => {
    const clause = buildWritePreconditionClause({ ifMatch: ['aaa'] }, 9)
    expect(clause.sql).toBe(
      '(object_mappings.deleted_at IS NULL AND COALESCE(object_mappings.md5, object_mappings.cid) = ANY($9::text[]))',
    )
    expect(clause.values).toEqual([['aaa']])
  })

  it('numbers the parameters after the ones the statement already uses', () => {
    const clause = buildWritePreconditionClause(
      { ifMatch: ['aaa'], ifNoneMatch: ['bbb'] },
      9,
    )
    expect(clause.sql).toContain('ANY($9::text[])')
    expect(clause.sql).toContain('ANY($10::text[])')
    expect(clause.values).toEqual([['aaa'], ['bbb']])
  })

  it('treats If-Match: * as "a live row exists"', () => {
    expect(buildWritePreconditionClause({ ifMatch: '*' }, 9).sql).toBe(
      'object_mappings.deleted_at IS NULL',
    )
  })

  it('ignores If-Unmodified-Since when If-Match is present', () => {
    const clause = buildWritePreconditionClause(
      { ifMatch: ['aaa'], ifUnmodifiedSince: new Date('2026-01-01T00:00:00Z') },
      9,
    )
    expect(clause.sql).not.toContain('updated_at')
  })
})

describe('S3 write precondition evaluation before the upload', () => {
  const current = {
    entityTag: 'aaa',
    lastModified: new Date('2026-01-01T00:00:00Z'),
  }

  it('lets an unconditional write through', () => {
    expect(evaluateWritePreconditions(undefined, current)).toBe('proceed')
  })

  it('refuses to create a key that exists', () => {
    expect(evaluateWritePreconditions({ ifNoneMatch: '*' }, current)).toBe('failed')
  })

  it('creates a key that does not exist', () => {
    expect(evaluateWritePreconditions({ ifNoneMatch: '*' }, null)).toBe('proceed')
  })

  it('refuses If-Match against a key that does not exist, including If-Match: *', () => {
    expect(evaluateWritePreconditions({ ifMatch: ['aaa'] }, null)).toBe('failed')
    expect(evaluateWritePreconditions({ ifMatch: '*' }, null)).toBe('failed')
  })

  it('refuses an If-Match that names no strong tag', () => {
    expect(evaluateWritePreconditions({ ifMatch: [] }, current)).toBe('failed')
    expect(evaluateReadPreconditions({ ifMatch: [] }, current)).toEqual({
      kind: 'precondition-failed',
    })
  })

  it('refuses a stale If-Match and accepts a matching one', () => {
    expect(evaluateWritePreconditions({ ifMatch: ['bbb'] }, current)).toBe('failed')
    expect(evaluateWritePreconditions({ ifMatch: ['aaa'] }, current)).toBe('proceed')
  })
})

describe('S3 read precondition evaluation', () => {
  const current = {
    entityTag: 'aaa',
    lastModified: new Date('2026-01-01T00:00:00Z'),
  }

  it('answers 304 for a matching If-None-Match', () => {
    expect(evaluateReadPreconditions({ ifNoneMatch: ['aaa'] }, current)).toEqual({
      kind: 'not-modified',
    })
  })

  it('reads normally when the tag differs', () => {
    expect(evaluateReadPreconditions({ ifNoneMatch: ['bbb'] }, current)).toEqual({
      kind: 'proceed',
    })
  })

  it('answers 304 when If-Modified-Since is not older than the object', () => {
    expect(
      evaluateReadPreconditions(
        { ifModifiedSince: new Date('2026-01-01T00:00:00Z') },
        current,
      ),
    ).toEqual({ kind: 'not-modified' })
  })

  it('answers 412 for a stale If-Match', () => {
    expect(evaluateReadPreconditions({ ifMatch: ['bbb'] }, current)).toEqual({
      kind: 'precondition-failed',
    })
  })
})
