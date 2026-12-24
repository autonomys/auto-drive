-- A key keeps one version row per CID. createMapping rewrites the row of a CID
-- the key already has; this removes the rows appended before it did so. Apply it
-- once no host runs older code, whose append of such a CID the unique index
-- refuses.
--
-- Every reader already treated a key's rows of one CID as a single version and
-- read only the newest of them, so keeping the newest row changes no response.
--
-- The lock keeps writes out between the DELETE and the index build: a
-- duplicate written in between would fail the build.
LOCK TABLE "S3".object_versions IN SHARE ROW EXCLUSIVE MODE;

DELETE FROM "S3".object_versions
WHERE id IN (
  SELECT id
  FROM (
    SELECT id, row_number() OVER (
      PARTITION BY owner_oauth_provider, owner_oauth_user_id, bucket, "key", cid
      ORDER BY id DESC
    ) AS newest_first
    FROM "S3".object_versions
  ) ranked
  WHERE newest_first > 1
);

-- DROP INDEX blocks reads until commit, so it comes after the build.
CREATE UNIQUE INDEX object_versions_cid_unique_idx
    ON "S3".object_versions (owner_oauth_provider, owner_oauth_user_id, bucket, "key", cid);
DROP INDEX "S3".object_versions_cid_idx;
ALTER INDEX "S3".object_versions_cid_unique_idx RENAME TO object_versions_cid_idx;
