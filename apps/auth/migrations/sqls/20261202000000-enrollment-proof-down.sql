ALTER TABLE users.organization_membership_changes
  DROP COLUMN IF EXISTS enrollment_signature;
ALTER TABLE users.organization_membership_changes
  DROP COLUMN IF EXISTS enrollment_message;
