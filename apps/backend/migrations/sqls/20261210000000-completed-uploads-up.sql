-- What a client still needs to know about an upload once it is complete. Its
-- uploads.uploads row, parts and blockstore entries are removed when its nodes
-- are migrated, so GET /uploads/:uploadId and a repeated completion answer from
-- here with the upload's CID. Written when the upload moves to migrating, in the
-- same transaction. Rows are pruned after a retention period
-- (UPLOAD_COMPLETED_RETENTION_MS, 30 days) and removed with the user's account.
--
-- Apply before deploying the code: completing an upload writes here.
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS uploads.completed_uploads (
  upload_id text PRIMARY KEY,
  "type" text NOT NULL,
  "name" text NOT NULL,
  oauth_provider text NOT NULL,
  oauth_user_id text NOT NULL,
  cid text NOT NULL,
  created_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now()
);

-- For the prune, which deletes the oldest records first.
CREATE INDEX IF NOT EXISTS completed_uploads_completed_at_idx
  ON uploads.completed_uploads (completed_at);

-- A file in a folder upload is looked up by its relative ID on every create.
-- On md5(relative_id), not relative_id: a relative ID has no length limit, and
-- a btree entry can't be larger than 2,704 bytes, so a long one would make its
-- insert fail. Queries match md5(relative_id) = md5($id) AND relative_id = $id.
-- uploads.uploads keeps no row once an upload is migrated, only those still in
-- progress, failed or abandoned, so the build is short. It blocks writes to the
-- table while it runs, and lock_timeout stops it queueing behind a long
-- transaction.
CREATE INDEX IF NOT EXISTS uploads_root_upload_id_relative_id_md5_idx
  ON uploads.uploads (root_upload_id, md5(relative_id));
