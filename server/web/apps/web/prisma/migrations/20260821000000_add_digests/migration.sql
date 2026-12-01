CREATE TYPE "DigestCadence" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY');
CREATE TYPE "DigestSubjectType" AS ENUM ('USER', 'ORGANIZATION');
-- SKIPPED_INELIGIBLE is a terminal tombstone, not a delete: fan-out's
-- NOT EXISTS guard on (subject, cadence, period_start) is the only dedupe, so
-- removing the row would let any disagreement between the SQL candidate filter
-- and the TypeScript entitlement check re-create and re-publish it every run.
CREATE TYPE "DigestStatus" AS ENUM ('PENDING', 'GENERATING', 'READY', 'SKIPPED_EMPTY', 'SKIPPED_INELIGIBLE', 'FAILED');
CREATE TYPE "DigestVariant" AS ENUM ('FULL', 'NUDGE');

CREATE TABLE "digest_preferences" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "subject_type" "DigestSubjectType" NOT NULL,
    "user_id" INTEGER,
    "organization_id" INTEGER,
    "daily" BOOLEAN NOT NULL DEFAULT false,
    "weekly" BOOLEAN NOT NULL DEFAULT true,
    "monthly" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "digest_preferences_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "digest_preferences_subject_check" CHECK (
      ("subject_type" = 'USER' AND "user_id" IS NOT NULL AND "organization_id" IS NULL)
      OR
      ("subject_type" = 'ORGANIZATION' AND "organization_id" IS NOT NULL AND "user_id" IS NULL)
    )
);

CREATE TABLE "digests" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "subject_type" "DigestSubjectType" NOT NULL,
    "user_id" INTEGER,
    "organization_id" INTEGER,
    "cadence" "DigestCadence" NOT NULL,
    "period_start" TIMESTAMP(3) NOT NULL,
    "period_end" TIMESTAMP(3) NOT NULL,
    "status" "DigestStatus" NOT NULL DEFAULT 'PENDING',
    "variant" "DigestVariant" NOT NULL DEFAULT 'FULL',
    "share_slug" UUID NOT NULL DEFAULT gen_random_uuid(),
    -- Sharing is opt-in: an ORGANIZATION digest's shared page renders each
    -- contributor's name and dollar spend, so default-on would publish
    -- per-employee cost data to an anonymous capability URL with no owner
    -- action. The delivered email links to the authenticated route instead.
    "sharing_enabled" BOOLEAN NOT NULL DEFAULT false,
    "headline" VARCHAR(512),
    "executive_summary_markdown" TEXT,
    "encrypted_body" TEXT,
    "key_version" VARCHAR(32),
    "metrics" JSONB,
    "model" VARCHAR(256),
    "input_tokens" BIGINT NOT NULL DEFAULT 0,
    "output_tokens" BIGINT NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    -- Separate budget from `attempts`: sharing one counter let generation
    -- retries starve delivery, leaving a READY row that is never emailed.
    "email_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "emailed_at" TIMESTAMP(3),
    -- Expiring exclusive claims. A worker cannot release its own claim when it
    -- is SIGKILLed/evicted/OOMs, so each phase records when it was claimed and
    -- any worker may reclaim a lease older than DIGEST_CLAIM_LEASE_MS.
    -- `attempts` alone is not a claim: it changes no predicate, so concurrent
    -- deliveries both matched READY AND emailed_at IS NULL and both sent.
    "generation_claimed_at" TIMESTAMP(3),
    "email_claimed_at" TIMESTAMP(3),
    -- Fencing token, rotated on every claim acquisition. Lease timestamps alone
    -- only stop an ordinary concurrent claim; they do nothing about a worker
    -- that is merely slow. Completion writes match on this token so a stale
    -- holder whose lease was reclaimed updates zero rows.
    "claim_token" UUID,
    -- Set once the row's job is actually published. Rows are committed before
    -- publishing, so `enqueued_at IS NULL` is exactly "committed but never
    -- enqueued" — the set the reconciliation sweep recovers. Without it the
    -- sweep cannot distinguish a stranded row from one whose job is published
    -- and merely waiting on a backlogged worker.
    "enqueued_at" TIMESTAMP(3),
    -- Explicit consumer-requested-requeue marker, set when the worker acks a
    -- job because generation is disabled. Age cannot distinguish "raced" from
    -- "legitimately backlogged", so the reconciliation sweep keys on this
    -- rather than on how old `enqueued_at` is. Survives the publish/stamp race
    -- because the post-publish update writes `enqueued_at` only.
    "requeue_requested_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "digests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "digests_subject_check" CHECK (
      ("subject_type" = 'USER' AND "user_id" IS NOT NULL AND "organization_id" IS NULL)
      OR
      ("subject_type" = 'ORGANIZATION' AND "organization_id" IS NOT NULL AND "user_id" IS NULL)
    ),
    CONSTRAINT "digests_period_check" CHECK ("period_end" > "period_start")
);

CREATE UNIQUE INDEX "digest_preferences_external_id_key" ON "digest_preferences"("external_id");
CREATE UNIQUE INDEX "digest_preferences_user_id_key" ON "digest_preferences"("user_id");
CREATE UNIQUE INDEX "digest_preferences_organization_id_key" ON "digest_preferences"("organization_id");
CREATE UNIQUE INDEX "digests_external_id_key" ON "digests"("external_id");
CREATE UNIQUE INDEX "digests_share_slug_key" ON "digests"("share_slug");
CREATE UNIQUE INDEX "digests_user_id_cadence_period_start_key" ON "digests"("user_id", "cadence", "period_start");
CREATE UNIQUE INDEX "digests_organization_id_cadence_period_start_key" ON "digests"("organization_id", "cadence", "period_start");
CREATE INDEX "digests_subject_type_status_created_at_idx" ON "digests"("subject_type", "status", "created_at");
-- Backs the fan-out reconciliation sweep over PENDING rows whose job was never
-- published (publisher threw, or the process died between insert and publish).
CREATE INDEX "digests_status_created_at_idx" ON "digests"("status", "created_at");

ALTER TABLE "digest_preferences" ADD CONSTRAINT "digest_preferences_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "digest_preferences" ADD CONSTRAINT "digest_preferences_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "digests" ADD CONSTRAINT "digests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "digests" ADD CONSTRAINT "digests_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
