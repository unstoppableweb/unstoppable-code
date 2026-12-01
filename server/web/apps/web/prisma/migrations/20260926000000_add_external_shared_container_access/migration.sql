-- Shared-container grants and pending invitations are live authorization state
-- and remain intentionally excluded from datastream_publication. The new
-- organization_configs column is covered automatically because that table is
-- published whole-table; no manual publication migration is required.

CREATE TYPE "SharedContainerGrantAudience" AS ENUM ('ORGANIZATION', 'DIRECT');

ALTER TABLE "organization_configs"
ADD COLUMN "allow_external_container_sharing" BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE "shared_containers"
DROP CONSTRAINT "shared_containers_organization_id_owner_user_id_fkey",
ALTER COLUMN "organization_id" DROP NOT NULL;

ALTER TABLE "shared_containers"
ADD CONSTRAINT "shared_containers_owner_user_id_fkey"
FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_containers_organization_id_owner_user_id_fkey"
FOREIGN KEY ("organization_id", "owner_user_id")
REFERENCES "organization_users"("organization_id", "user_id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "shared_container_grants"
DROP CONSTRAINT "shared_container_grants_container_id_organization_id_fkey",
DROP CONSTRAINT "shared_container_grants_organization_id_recipient_user_id_fkey",
ALTER COLUMN "organization_id" DROP NOT NULL,
ADD COLUMN "audience" "SharedContainerGrantAudience" NOT NULL DEFAULT 'ORGANIZATION',
ADD COLUMN "recipient_email" VARCHAR(256),
ADD COLUMN "last_notified_at" TIMESTAMP(3);

ALTER TABLE "shared_container_grants"
ADD CONSTRAINT "shared_container_grants_container_id_fkey"
FOREIGN KEY ("container_id") REFERENCES "shared_containers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_grants_recipient_user_id_fkey"
FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_grants_container_id_organization_id_fkey"
FOREIGN KEY ("container_id", "organization_id")
REFERENCES "shared_containers"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_grants_organization_id_recipient_user_id_fkey"
FOREIGN KEY ("organization_id", "recipient_user_id")
REFERENCES "organization_users"("organization_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_grants_audience_organization_check"
CHECK (("audience" = 'ORGANIZATION'::"SharedContainerGrantAudience") = ("organization_id" IS NOT NULL));

-- A cross-row ownership assertion cannot be expressed as a PostgreSQL CHECK.
-- This trigger is its structural equivalent and also serializes against a
-- concurrent empty-container re-home by taking the parent row lock.
CREATE FUNCTION "validate_shared_container_grant_audience"() RETURNS TRIGGER AS $$
DECLARE
    container_organization_id INTEGER;
BEGIN
    SELECT "organization_id" INTO container_organization_id
    FROM "shared_containers"
    WHERE "id" = NEW."container_id"
    FOR KEY SHARE;

    IF NOT FOUND THEN
        RETURN NEW;
    END IF;
    IF container_organization_id IS NULL
       AND NEW."audience" <> 'DIRECT'::"SharedContainerGrantAudience" THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            CONSTRAINT = 'shared_container_personal_direct_grants_only',
            MESSAGE = 'Personal shared containers may only have direct grants';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_grant_audience_invariant"
BEFORE INSERT OR UPDATE OF "container_id", "organization_id", "audience"
ON "shared_container_grants"
FOR EACH ROW EXECUTE FUNCTION "validate_shared_container_grant_audience"();

ALTER TABLE "shared_container_staging_sessions"
DROP CONSTRAINT "shared_container_staging_sessions_container_id_organization_id_fkey",
ALTER COLUMN "organization_id" DROP NOT NULL;

ALTER TABLE "shared_container_staging_sessions"
ADD CONSTRAINT "shared_container_staging_sessions_container_id_fkey"
FOREIGN KEY ("container_id") REFERENCES "shared_containers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_staging_sessions_container_id_organization_id_fkey"
FOREIGN KEY ("container_id", "organization_id")
REFERENCES "shared_containers"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "shared_container_pending_invites" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "container_id" INTEGER NOT NULL,
    "normalized_email" VARCHAR(256) NOT NULL,
    "invited_by_user_id" INTEGER NOT NULL,
    "capabilities" "SharedContainerCapability"[] NOT NULL DEFAULT ARRAY['VIEW']::"SharedContainerCapability"[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_notified_at" TIMESTAMP(3),
    CONSTRAINT "shared_container_pending_invites_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_pending_invites_capabilities_check"
      CHECK ("capabilities" = ARRAY['VIEW']::"SharedContainerCapability"[])
);

CREATE UNIQUE INDEX "shared_container_pending_invites_external_id_key"
ON "shared_container_pending_invites"("external_id");
CREATE UNIQUE INDEX "shared_container_pending_invites_container_id_normalized_email_key"
ON "shared_container_pending_invites"("container_id", "normalized_email");
CREATE INDEX "shared_container_pending_invites_normalized_email_created_at_idx"
ON "shared_container_pending_invites"("normalized_email", "created_at");
CREATE INDEX "shared_container_pending_invites_invited_by_user_id_created_at_idx"
ON "shared_container_pending_invites"("invited_by_user_id", "created_at");

ALTER TABLE "shared_container_pending_invites"
ADD CONSTRAINT "shared_container_pending_invites_container_id_fkey"
FOREIGN KEY ("container_id") REFERENCES "shared_containers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_pending_invites_invited_by_user_id_fkey"
FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
