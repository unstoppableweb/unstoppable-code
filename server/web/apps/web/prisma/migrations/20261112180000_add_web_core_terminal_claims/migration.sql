-- CAN-6549: the web core sweep ends the cloud terminals of a session that
-- ended without a sign-out release (gone or expired). `claimed_at` is when
-- a kill took a row: while it holds the row, no other kill takes it and a
-- create replayed with the same key cannot claim it back. Additive: a
-- nullable column, null on every existing row.
--
-- PUBLICATION REVIEW: `web_core_terminals` is operational state and is not
-- a member of `datastream_publication`, so no manual-migrations change is
-- required.

-- AlterTable
ALTER TABLE "web_core_terminals" ADD COLUMN "claimed_at" TIMESTAMP(3);
