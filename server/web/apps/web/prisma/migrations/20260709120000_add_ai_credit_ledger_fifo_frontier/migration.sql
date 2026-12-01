-- AI credit ledger FIFO consumption cursor (CAN-1025 / T10).
--
-- Bounds each USAGE debit's FIFO walk to the live unspent tail instead of
-- re-scanning every positive row for the owner. `frontier_entry_id` points at
-- the id of the oldest positive ledger row still carrying unspent balance after
-- a write (NULL = all positives consumed / overdrafted); `frontier_consumed_credits`
-- is how much of that row is already spent. Both are operational cache, not
-- accounting data, and are NULL for any row written before this migration — a
-- NULL cursor is a safe hint the service falls back from to the exact
-- full-history walk, so it self-heals on the next write. Additive and nullable:
-- the table is unseeded, so no backfill is required.
ALTER TABLE "ai_credit_ledger_entries"
    ADD COLUMN "frontier_entry_id" INTEGER,
    ADD COLUMN "frontier_consumed_credits" DECIMAL(12,6);
