-- A list of AI gateways per Personal account or organization (CAN-10011).
-- Each owner that has a gateway today gets exactly one row for it at
-- position 0, the default, with the same display name, URL, kind and models,
-- so model IDs, saved chats and the legacy revision are unchanged. The
-- `organization_configs.model_gateway_*` columns keep mirroring the default
-- for older clients; the service writes both in one transaction.
--
-- A Personal gateway's row takes its on/off from `enforce_member_model_gateway`,
-- which for Personal is the gateway's switch. An organization keeps that column
-- as the owner-level Offer to members, so its row starts on.
--
-- Rollout: code that predates this migration reads and writes only the legacy
-- columns. A gateway it changes during the rollout window, or after a
-- rollback, is reconciled into the default row at the owner's next gateway
-- write from current code: the legacy columns win for the default.
--
-- Cloud chat keys gain the gateway they belong to. Every key row of an owner
-- with a gateway is backfilled to that owner's default; rows of owners with no
-- gateway hold only a cleared key (a removal clears rather than deletes), so
-- they are deleted. Uniqueness moves to (organization, user, gateway). Code
-- that predates this migration upserts on the dropped (organization, user)
-- key, so its cloud key saves fail until the new code serves them; reads and
-- routing keep working. The delete can't be undone, and code that predates
-- this migration fails closed on keys saved after it: never roll web back past
-- this migration. Run the manual `20261211_exclude_ai_gateways` check right
-- after it.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `ai_gateways` is deliberately not published (CAN-10010 decision 10); the
-- manual `20261211_exclude_ai_gateways` check asserts it. `cloud_ai_gateway_keys`
-- is operational secret state outside the publication. No infrastructure
-- Datastream change is required.

-- CreateTable
CREATE TABLE "ai_gateways" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "display_name" VARCHAR(64),
    "base_url" TEXT NOT NULL,
    "kind" VARCHAR(32),
    "models" JSONB NOT NULL DEFAULT '[]',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_gateways_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ai_gateways_external_id_key" ON "ai_gateways"("external_id");

-- CreateIndex
CREATE INDEX "ai_gateways_organization_id_position_idx" ON "ai_gateways"("organization_id", "position");

-- AddForeignKey
ALTER TABLE "ai_gateways" ADD CONSTRAINT "ai_gateways_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization_configs"("organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: one default row per owner with a gateway URL.
INSERT INTO "ai_gateways" (
    "external_id", "organization_id", "position", "display_name", "base_url",
    "kind", "models", "enabled"
)
SELECT
    gen_random_uuid(),
    c."organization_id",
    0,
    c."model_gateway_display_name",
    c."model_gateway_base_url",
    c."model_gateway_kind",
    COALESCE(c."model_gateway_models", '[]'::jsonb),
    CASE
        WHEN o."personal_owner_user_id" IS NOT NULL
            THEN c."enforce_member_model_gateway"
        ELSE true
    END
FROM "organization_configs" c
JOIN "organizations" o ON o."id" = c."organization_id"
WHERE c."model_gateway_base_url" IS NOT NULL;

-- Cloud chat keys: the gateway each key belongs to.
ALTER TABLE "cloud_ai_gateway_keys" ADD COLUMN "gateway_id" UUID;

UPDATE "cloud_ai_gateway_keys" k
SET "gateway_id" = g."external_id"
FROM "ai_gateways" g
WHERE g."organization_id" = k."organization_id" AND g."position" = 0;

DELETE FROM "cloud_ai_gateway_keys" WHERE "gateway_id" IS NULL;

ALTER TABLE "cloud_ai_gateway_keys" ALTER COLUMN "gateway_id" SET NOT NULL;

-- DropIndex
DROP INDEX "cloud_ai_gateway_keys_organization_id_user_id_key";

-- CreateIndex
CREATE UNIQUE INDEX "cloud_ai_gateway_keys_organization_id_user_id_gateway_id_key" ON "cloud_ai_gateway_keys"("organization_id", "user_id", "gateway_id");
