-- Plain index builds block writes; see docs/abuse-admin-api.md for rollout.
-- Ops may prebuild CONCURRENTLY, but must verify equivalent definitions/validity.
CREATE INDEX IF NOT EXISTS "users_created_at_idx" ON "users"("created_at");
CREATE INDEX IF NOT EXISTS "user_api_keys_created_ip_idx" ON "user_api_keys"("created_ip");
CREATE INDEX IF NOT EXISTS "sessions_ip_address_idx" ON "sessions"("ip_address");
CREATE INDEX IF NOT EXISTS "daily_drip_network_claims_user_id_idx" ON "daily_drip_network_claims"("user_id");
CREATE INDEX IF NOT EXISTS "ai_credit_ledger_entries_daily_drip_created_user_idx" ON "ai_credit_ledger_entries"("created_at", "user_id") WHERE "transaction_type" = 'DAILY_DRIP';
-- KNOWN DRIFT: Prisma cannot express this index; reject generated DROP statements.
CREATE INDEX IF NOT EXISTS "users_email_domain_idx" ON "users"(lower(split_part("email", '@', 2)));
-- Keeps ordinary frontier/bucket reads from scanning a user's full ledger.
CREATE INDEX IF NOT EXISTS "ai_credit_ledger_entries_abuse_reclaim_user_idx" ON "ai_credit_ledger_entries"("user_id") WHERE "transaction_type" = 'GRANT' AND "amount_credits" < 0 AND "idempotency_key" LIKE 'abuse:%';
