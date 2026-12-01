-- Cloud memory consolidation backoff (CAN-5187), per
-- docs/planning/2026-10-27-cloud-memory-sync/README.md section 18.1.
--
-- Additive only: two columns on `memory_sync_scopes`. `cloud_attempts`
-- counts the Cloud backstop's attempts that ended without a commit since the
-- scope's last consolidation, and `next_cloud_attempt_at` is when the
-- backstop may try the scope again, so a refused, clean or failed scope no
-- longer holds the head of the candidate queue. Every existing scope starts
-- with no attempts and no wait.
--
-- `memory_sync_scopes` is intentionally excluded from `datastream_publication`
-- (see 20261103120000_add_memory_sync), so no manual publication migration or
-- Datastream configuration change is needed.

-- AlterTable
ALTER TABLE "memory_sync_scopes" ADD COLUMN     "cloud_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "next_cloud_attempt_at" TIMESTAMP(3);
