-- Bind mobile OAuth completion to the browser session that started the flow.
-- A random nonce is set in an httpOnly, SameSite=Lax cookie at oauth-start and
-- its hash is stored here; oauth-complete requires the cookie to match before
-- minting a bearer-token exchange code. This stops a CSRFed logged-in browser
-- from completing an attacker-initiated flow. Nullable and enforced in
-- application code (the table is unreleased; pre-existing rows cannot complete).
ALTER TABLE "mobile_oauth_codes"
  ADD COLUMN "browser_nonce_hash" VARCHAR(64);
