-- When the upload was charged, set in the same transaction as the charge, so
-- a completion that is retried after the charge committed is not charged
-- again. NULL until charged. A nullable column does not rewrite the table.
ALTER TABLE uploads.uploads ADD COLUMN charged_at timestamp;
