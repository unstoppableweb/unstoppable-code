-- On-PR provenance writer (CAN-383). Track the GitHub comment Canopy posts on a
-- PR carrying the run's provenance rollup: `provenance_comment_id` is the posted
-- comment id (for a direct PATCH on re-sync) and `provenance_posted_at` is the
-- last-post instant, doubling as the write throttle marker. Both null until the
-- first successful post; a failed write leaves them untouched so ingest retries.

-- AlterTable
ALTER TABLE "worktree_pull_requests"
    ADD COLUMN "provenance_comment_id" BIGINT,
    ADD COLUMN "provenance_posted_at" TIMESTAMP(3);
