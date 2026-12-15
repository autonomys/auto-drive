SET LOCAL lock_timeout = '5s';

-- An end user's download of a file they uploaded is recorded with source
-- end_user_free: it is not charged to the account's download allowance.
-- interactions is locked before accounts, the order in which an insert into
-- interactions takes them for its foreign key.
ALTER TABLE public.interactions DROP CONSTRAINT IF EXISTS interactions_source_check;
ALTER TABLE public.interactions ADD CONSTRAINT interactions_source_check
  CHECK (source IN ('free_tier', 'purchased', 'free_credits', 'end_user_free')) NOT VALID;

-- The most each of a partner's end users may download, free, of the files they
-- uploaded in a rolling 24 hours, as a multiple of the bytes they have
-- uploaded, set by Auto Drive admins. 0 stops those downloads. A constant default does not rewrite
-- the table.
ALTER TABLE public.accounts
  ADD COLUMN end_user_download_multiple integer NOT NULL DEFAULT 3
  CHECK (end_user_download_multiple >= 0);
