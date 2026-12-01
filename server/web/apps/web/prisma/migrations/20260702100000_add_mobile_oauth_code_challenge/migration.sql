-- Bind the mobile OAuth exchange code to the initiating app via PKCE (RFC 7636).
-- Nullable: the column is enforced in application code, and pre-existing rows
-- (none in practice; the table is unreleased) simply cannot be redeemed.
ALTER TABLE "mobile_oauth_codes"
  ADD COLUMN "code_challenge" VARCHAR(128);
