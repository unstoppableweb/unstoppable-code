-- REG-3059: cloud agent action writes are idempotent by the write's
-- idempotency key, and overlapping attempts of one write are serialized.
--
-- `cloud_agent_action_reservations`: a reservation is held per user, actor,
-- and idempotency key, so a retried tool call finds its original limit
-- reservation instead of taking another slot. `owner_attempt_id` names the
-- attempt that took it (only that attempt may release it), and
-- `committed_at` makes it permanent once its write committed. `uncertain`
-- marks a reservation whose write may have happened (its outcome was
-- unknown): the mark survives a takeover, no release frees the row, and
-- only a commit settles it. The columns
-- are nullable and the migration does not backfill: rows reserved before it
-- never match a retry, and Postgres unique indexes admit any number of NULLs.
--
-- `cloud_agent_action_receipts` holds one row per user and key: the
-- request's `fingerprint`, the claim of the attempt writing it
-- (`claim_attempt_id`, leased until `claim_expires_at`), then the complete
-- tool result it committed, which a retry with the same fingerprint returns
-- unchanged; another fingerprint under the key is a conflict. A row is in
-- one of three states and keeps its fingerprint in each: claimed (a live
-- claim), uncertain (`uncertain_at`: an attempt's write may have happened,
-- or its claim's lease expired, so only the same request may claim the key
-- again), or committed (`committed_at` and `result`, which replaces the
-- uncertain mark). Rows are
-- pruned after the retention window; like the reservations, the table stays
-- out of the Datastream publication.

-- AlterTable
ALTER TABLE "cloud_agent_action_reservations" ADD COLUMN     "actor_key" TEXT,
ADD COLUMN     "committed_at" TIMESTAMP(3),
ADD COLUMN     "idempotency_key" TEXT,
ADD COLUMN     "owner_attempt_id" VARCHAR(64),
ADD COLUMN     "uncertain" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "cloud_agent_action_receipts" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "fingerprint" CHAR(64) NOT NULL,
    "claim_attempt_id" VARCHAR(64),
    "claim_expires_at" TIMESTAMP(3),
    "result" JSONB,
    "committed_at" TIMESTAMP(3),
    "uncertain_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_agent_action_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "cloud_agent_action_receipts_user_id_created_at_idx" ON "cloud_agent_action_receipts"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_agent_action_receipts_user_id_idempotency_key_key" ON "cloud_agent_action_receipts"("user_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "cloud_agent_action_reservations_user_id_actor_key_idempoten_key" ON "cloud_agent_action_reservations"("user_id", "actor_key", "idempotency_key");

-- AddForeignKey
ALTER TABLE "cloud_agent_action_receipts" ADD CONSTRAINT "cloud_agent_action_receipts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

