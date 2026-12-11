-- What a client still needs to know about an upload once it is complete. Its
-- uploads.uploads row, parts and blockstore entries are removed when its nodes
-- are migrated, so GET /uploads/:uploadId and a repeated completion answer from
-- here with the upload's CID. Written when the upload moves to migrating, in the
-- same transaction. Rows are removed with the user's account.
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

-- A file in a folder upload is looked up by its relative ID on every create.
-- uploads.uploads holds only uploads that aren't migrated yet, so the build is
-- short.
CREATE INDEX IF NOT EXISTS uploads_root_upload_id_relative_id_idx
  ON uploads.uploads (root_upload_id, relative_id);
