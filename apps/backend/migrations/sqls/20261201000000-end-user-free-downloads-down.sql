SET LOCAL lock_timeout = '5s';

-- As purchased, which no download allowance counts, so the downloads stay
-- uncharged.
UPDATE public.interactions SET source = 'purchased'
WHERE source = 'end_user_free';
ALTER TABLE public.interactions DROP CONSTRAINT IF EXISTS interactions_source_check;
ALTER TABLE public.interactions ADD CONSTRAINT interactions_source_check
  CHECK (source IN ('free_tier', 'purchased', 'free_credits')) NOT VALID;

ALTER TABLE public.accounts DROP COLUMN IF EXISTS end_user_download_multiple;
