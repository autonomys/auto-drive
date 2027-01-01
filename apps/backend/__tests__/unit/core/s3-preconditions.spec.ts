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

  it('rejects every update for If-None-Match: *', () => {
    const clause = buildWritePreconditionClause({ ifNoneMatch: '*' }, 9)
    expect(clause.sql).toBe('FALSE')
    expect(clause.values).toEqual([])
  })

  it('compares the current entity tag for a list of tags', () => {
    const clause = buildWritePreconditionClause({ ifMatch: ['aaa'] }, 9)
    expect(clause.sql).toBe('COALESCE(object_mappings.md5, object_mappings.cid) = ANY($9::text[])')
    expect(clause.values).toEqual([['aaa']])
  })

  it('numbers the parameters after the ones the statement already uses', () => {
    const clause = buildWritePreconditionClause(
      { ifMatch: ['aaa'], ifNoneMatch: ['bbb'] },
      9,
    )
    expect(clause.sql).toBe(
      'COALESCE(object_mappings.md5, object_mappings.cid) = ANY($9::text[]) AND NOT (COALESCE(object_mappings.md5, object_mappings.cid) = ANY($10::text[]))',
    )
    expect(clause.values).toEqual([['aaa'], ['bbb']])
  })

  it('treats If-Match: * as "the row exists", which the conflict target guarantees', () => {
    expect(buildWritePreconditionClause({ ifMatch: '*' }, 9).sql).toBe('TRUE')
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
