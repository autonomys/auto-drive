-- Restores the non-unique index. The older rows the forward migration removed
-- are not restored: every reader used only the newest row of a CID, which is
-- still there.
DROP INDEX "S3".object_versions_cid_idx;
CREATE INDEX object_versions_cid_idx
    ON "S3".object_versions (owner_oauth_provider, owner_oauth_user_id, bucket, "key", cid);
