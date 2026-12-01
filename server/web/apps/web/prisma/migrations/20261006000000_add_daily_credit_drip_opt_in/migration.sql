-- ---------------------------------------------------------------------------
-- Daily free AI-credit drip becomes opt-in.
--
-- Adds the per-user opt-in flag and the "decided" timestamp. Every account,
-- including every new one, defaults to off. The grandfathering backfill lives in
-- the next migration, `20261006000001_backfill_daily_credit_drip_opt_in`:
-- Prisma applies each migration in its own transaction, so keeping the ledger
-- scan out of this one releases the ACCESS EXCLUSIVE lock this ALTER takes on
-- "users" before the scan starts. `migrate deploy` applies both before the code
-- that reads the columns serves traffic, so grandfathered users are never seen
-- as opted out.
--
-- `ADD COLUMN ... NOT NULL DEFAULT false` is metadata-only on PostgreSQL 11+, so
-- the ALTER does not rewrite "users".
--
-- public.users is published to Datastream as a whole table, without an explicit
-- column list. Added columns are picked up automatically and require no manual
-- publication migration.
-- ---------------------------------------------------------------------------
ALTER TABLE "users"
  ADD COLUMN "daily_credit_drip_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "daily_credit_drip_decided_at" TIMESTAMP(3);
