-- The quota of a partner's end users who have none of their own, set by the
-- partner's organisation admins. NULL until they set it: those end users
-- follow the per-person maximum. Never applied above that maximum, which
-- stays the ceiling for every API key. A nullable column does not rewrite the
-- table.
ALTER TABLE public.accounts
  ADD COLUMN default_end_user_quota_bytes bigint
  CHECK (default_end_user_quota_bytes >= 0);
