-- Profile-feature rows are live authorization state, not an analytics payload.
-- `organization_member_digest_features` is intentionally absent from
-- `datastream_publication`, so this additive schema change needs no manual
-- publication migration or external Datastream configuration change.
CREATE TABLE "organization_member_digest_features" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "digest_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "organization_member_digest_features_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "organization_member_digest_features_external_id_key"
ON "organization_member_digest_features"("external_id");

CREATE UNIQUE INDEX "organization_member_digest_features_organization_id_user_id_digest_id_key"
ON "organization_member_digest_features"("organization_id", "user_id", "digest_id");

CREATE INDEX "organization_member_digest_features_digest_id_idx"
ON "organization_member_digest_features"("digest_id");

ALTER TABLE "organization_member_digest_features"
ADD CONSTRAINT "organization_member_digest_features_organization_id_user_id_fkey"
FOREIGN KEY ("organization_id", "user_id")
REFERENCES "organization_users"("organization_id", "user_id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "organization_member_digest_features"
ADD CONSTRAINT "organization_member_digest_features_digest_id_fkey"
FOREIGN KEY ("digest_id") REFERENCES "digests"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
