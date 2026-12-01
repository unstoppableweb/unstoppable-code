-- Immutable, content-addressed capability bundle store (REG-2782).
--
-- One row per produced CapabilityBundleV1, keyed by its digest ('cb:v1:' +
-- base64url sha256 of the canonical serialization; VARCHAR(64) leaves
-- headroom for a longer future version prefix). `payload` is the parsed
-- canonical serialization, so re-serializing it canonically re-derives
-- `digest`. Rows are immutable: created once per digest via an idempotent
-- upsert and never updated, hence no `updated_at` column; the digest is the
-- public identifier, hence no `external_id` column (both deviations are
-- documented on the Prisma model).
--
-- Datastream: intentionally NOT added to `datastream_publication` — bundle
-- payloads are runtime execution inputs, not analytics data.

-- CreateTable
CREATE TABLE "capability_bundles" (
    "id" SERIAL NOT NULL,
    "digest" VARCHAR(64) NOT NULL,
    "version" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "created_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "capability_bundles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "capability_bundles_digest_key" ON "capability_bundles"("digest");

-- CreateIndex
CREATE INDEX "capability_bundles_created_by_user_id_created_at_idx" ON "capability_bundles"("created_by_user_id", "created_at");

-- AddForeignKey
-- Nullable creator with ON DELETE SET NULL, not the repo-default CASCADE:
-- bundle rows are content-addressed and shared across users, so a bundle must
-- outlive the account that happened to produce it first.
ALTER TABLE "capability_bundles" ADD CONSTRAINT "capability_bundles_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
