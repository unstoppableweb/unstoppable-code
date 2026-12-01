-- CAN-847: bearer-compatible mobile 2FA. When oauth-complete hits the two-factor
-- gate it now issues a short-lived, single-use challenge (instead of only
-- burning the flow) whose hash is stored here; POST /api/mobile/two-factor/verify
-- redeems it with a TOTP/backup code and promotes the row to an exchange code.
-- Nullable and unique, enforced in application code (the table is unreleased).
ALTER TABLE "mobile_oauth_codes"
  ADD COLUMN "challenge_code_hash" VARCHAR(64);

CREATE UNIQUE INDEX "mobile_oauth_codes_challenge_code_hash_key"
  ON "mobile_oauth_codes"("challenge_code_hash");
