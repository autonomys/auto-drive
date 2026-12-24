import { readFile } from 'node:fs/promises'
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals'
import { s3ObjectMappingsRepository } from '../../../src/infrastructure/repositories/s3/objectMappings.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { dbMigration } from '../../utils/dbMigrate.js'

// Object Lock / versioning read paths must report the current version's write
// time (object_versions.created_at), NOT object_mappings.updated_at — a
// BEFORE UPDATE trigger bumps updated_at on any update of the row without
// writing a new version, so it drifts from the write time. See issue #789 review.
describe('S3 object mappings repository — Last-Modified anchoring', () => {
  beforeAll(async () => {
    await dbMigration.up()
  })

  afterAll(async () => {
    await dbMigration.down()
  })

  const OWNER = 'google'
  const USER = 'objmap-repo-test-user'

  // Pin a version's created_at to a fixed past instant. object_versions has no
  // updated-timestamp trigger, so it stays put — letting us prove the read paths
  // use the version write time rather than the (trigger-bumped) mapping row.
  const pinVersionCreatedAt = async (
    bucket: string,
    key: string,
    cid: string,
    at: Date,
  ) => {
    const db = await getDatabase()
    await db.query({
      text: `
        UPDATE "S3".object_versions SET created_at = $6
        WHERE owner_oauth_provider = $1 AND owner_oauth_user_id = $2
          AND bucket = $3 AND "key" = $4 AND cid = $5
      `,
      values: [OWNER, USER, bucket, key, cid, at],
    })
  }

  it('listObjects reports the version write time, not the trigger-bumped updated_at', async () => {
    const bucket = 'worm-listing'
    const key = 'updated-at-drift.txt'
    await s3ObjectMappingsRepository.createMapping(
      OWNER,
      USER,
      bucket,
      key,
      'cidA',
      'md5A',
    )

    const writtenAt = new Date('2020-01-01T00:00:00.000Z')
    await pinVersionCreatedAt(bucket, key, 'cidA', writtenAt)

    // Any update of the row fires the BEFORE UPDATE trigger, bumping
    // object_mappings.updated_at to now without writing a new version.
    const db = await getDatabase()
    await db.query({
      text: `
        UPDATE "S3".object_mappings SET mtime = mtime
        WHERE owner_oauth_provider = $1 AND owner_oauth_user_id = $2
          AND bucket = $3 AND "key" = $4
      `,
      values: [OWNER, USER, bucket, key],
    })

    // The mapping's updated_at has drifted (trigger) well past the write time...
    const mapping = await s3ObjectMappingsRepository.findByKey(
      OWNER,
      USER,
      bucket,
      key,
    )
    expect(mapping).not.toBeNull()
    expect(mapping!.updatedAt.getTime()).toBeGreaterThan(writtenAt.getTime())

    // ...but listObjects reports the stable version write time.
    const listed = await s3ObjectMappingsRepository.listObjects(
      OWNER,
      USER,
      bucket,
      key,
      null,
      100,
    )
    const row = listed.find((o) => o.key === key)
    expect(row).toBeDefined()
    expect(row!.lastModified.getTime()).toBe(writtenAt.getTime())
  })

  it('findSoftDeletedByKey returns a soft-deleted key’s deleted_at (repeat-delete marker)', async () => {
    const bucket = 'worm-delete'
    const key = 'repeat-delete.txt'
    await s3ObjectMappingsRepository.createMapping(
      OWNER,
      USER,
      bucket,
      key,
      'cidA',
      'md5A',
    )

    // Before deletion: no soft-deleted row.
    expect(
      await s3ObjectMappingsRepository.findSoftDeletedByKey(
        OWNER,
        USER,
        bucket,
        key,
      ),
    ).toBeNull()

    await s3ObjectMappingsRepository.softDeleteMapping(
      OWNER,
      USER,
      bucket,
      key,
      'cidA',
    )

    // findByKey hides it, but findSoftDeletedByKey surfaces its deleted_at so a
    // repeat DeleteObject can report the current delete marker.
    expect(
      await s3ObjectMappingsRepository.findByKey(OWNER, USER, bucket, key),
    ).toBeNull()
    const deleted = await s3ObjectMappingsRepository.findSoftDeletedByKey(
      OWNER,
      USER,
      bucket,
      key,
    )
    expect(deleted).not.toBeNull()
    expect(deleted!.deletedAt).toBeInstanceOf(Date)

    // A key that never existed has no soft-deleted row.
    expect(
      await s3ObjectMappingsRepository.findSoftDeletedByKey(
        OWNER,
        USER,
        bucket,
        'never-existed.txt',
      ),
    ).toBeNull()
  })
})

describe('S3 object mappings repository: version rows', () => {
  beforeAll(async () => {
    await dbMigration.up()
  })

  afterAll(async () => {
    await dbMigration.down()
  })

  const OWNER = 'google'
  const USER = 'version-rows-repo-test-user'

  const versionCids = async (bucket: string, key: string) => {
    const db = await getDatabase()
    const rows = await db.query<{ cid: string }>({
      text: `
        SELECT cid FROM "S3".object_versions
        WHERE owner_oauth_provider = $1 AND owner_oauth_user_id = $2
          AND bucket = $3 AND "key" = $4
        ORDER BY id DESC
      `,
      values: [OWNER, USER, bucket, key],
    })
    return rows.rows.map((r) => r.cid)
  }

  it('keeps one row per CID, rewritten by the newest write of it', async () => {
    const bucket = 'versions-one-row'
    const key = 'k.txt'
    await s3ObjectMappingsRepository.createMapping(
      OWNER,
      USER,
      bucket,
      key,
      'cidX',
      'md5-first',
      '1000.5',
      { contentType: 'text/plain' },
    )
    await s3ObjectMappingsRepository.createMapping(
      OWNER,
      USER,
      bucket,
      key,
      'cidY',
    )
    for (const mtime of ['2000.5', '3000.5']) {
      await s3ObjectMappingsRepository.createMapping(
        OWNER,
        USER,
        bucket,
        key,
        'cidX',
        'md5-last',
        mtime,
        { contentType: 'text/html' },
      )
    }

    expect(await versionCids(bucket, key)).toEqual(['cidX', 'cidY'])

    const version = await s3ObjectMappingsRepository.findVersionByCid(
      OWNER,
      USER,
      bucket,
      key,
      'cidX',
    )
    expect(version).toMatchObject({
      md5: 'md5-last',
      mtime: '3000.5',
      metadata: { contentType: 'text/html' },
    })

    const listed = await s3ObjectMappingsRepository.listObjectVersions(
      OWNER,
      USER,
      bucket,
      '',
      null,
      10,
    )
    expect(listed.map((r) => r.cid)).toEqual(['cidX', 'cidY'])
    expect(listed[0].lastModified.getTime()).toBe(version!.createdAt.getTime())
    expect(listed[0].lastModified.getTime()).toBeGreaterThanOrEqual(
      listed[1].lastModified.getTime(),
    )
  })

  it('writes before and after the one-row-per-CID migration', async () => {
    const bucket = 'versions-migration'
    const key = 'k.txt'
    const db = await getDatabase()
    const migrate = async (direction: 'up' | 'down') =>
      db.query(
        await readFile(
          `migrations/sqls/20261218000000-s3-object-versions-one-row-per-cid-${direction}.sql`,
          'utf-8',
        ),
      )
    const write = (cid: string, mtime: string) =>
      s3ObjectMappingsRepository.createMapping(
        OWNER,
        USER,
        bucket,
        key,
        cid,
        null,
        mtime,
      )

    await migrate('down')
    await write('cidX', '1')
    // What a host on older code appends for a CID the key already has.
    await db.query({
      text: `
        INSERT INTO "S3".object_versions
          (owner_oauth_provider, owner_oauth_user_id, bucket, "key", cid, mtime)
        VALUES ($1, $2, $3, $4, 'cidX', '2')
      `,
      values: [OWNER, USER, bucket, key],
    })
    await write('cidY', '3')
    await write('cidX', '4')
    expect(await versionCids(bucket, key)).toEqual(['cidX', 'cidY', 'cidX'])

    await migrate('up')
    expect(await versionCids(bucket, key)).toEqual(['cidX', 'cidY'])
    const version = await s3ObjectMappingsRepository.findVersionByCid(
      OWNER,
      USER,
      bucket,
      key,
      'cidX',
    )
    expect(version?.mtime).toBe('4')

    await write('cidY', '5')
    expect(await versionCids(bucket, key)).toEqual(['cidY', 'cidX'])
  })

  it('keeps the current CID newest when writes of a key overlap', async () => {
    const bucket = 'versions-concurrent'
    const key = 'k.txt'
    await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        s3ObjectMappingsRepository.createMapping(
          OWNER,
          USER,
          bucket,
          key,
          `cid${i % 3}`,
        ),
      ),
    )

    const current = await s3ObjectMappingsRepository.findByKey(
      OWNER,
      USER,
      bucket,
      key,
    )
    const cids = await versionCids(bucket, key)
    expect([...cids].sort()).toEqual(['cid0', 'cid1', 'cid2'])
    expect(cids[0]).toBe(current?.cid)
  })
})
