-- The enrolment proof a partner end user signed: the EIP-4361 message and its
-- signature, kept whole so anyone can check them again. Set on an enrolment
-- that needed one. NULL for every other change.
--
-- Production runs on Aurora DSQL: run each statement in its own transaction,
-- as docs/auth.md lists them.
ALTER TABLE users.organization_membership_changes
  ADD COLUMN enrollment_message text;
ALTER TABLE users.organization_membership_changes
  ADD COLUMN enrollment_signature text;
