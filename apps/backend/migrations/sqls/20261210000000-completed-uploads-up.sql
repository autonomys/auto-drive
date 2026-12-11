-- What a client still needs to know about an upload once it is complete. Its
-- uploads.uploads row, parts and blockstore entries are removed when its nodes
-- are migrated, so GET /uploads/:uploadId and a repeated completion answer from
-- here with the upload's CID. Written when the upload moves to migrating, in the
-- same transaction. Rows aren't removed: one per completed upload.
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
