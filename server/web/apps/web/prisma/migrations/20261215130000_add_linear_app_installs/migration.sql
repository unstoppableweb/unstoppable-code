-- The "Unstoppable" Linear app's install in each Linear workspace (CAN-10228),
-- saved by `/api/v1/linear/install/callback`: the Linear organization and
-- OAuth client, the app's user and the token pair as
-- envelope-encrypted secrets. Additive: one new table; old code never reads
-- it, so this is safe under a rolling deploy.
--
-- PUBLICATION REVIEW (docs/web-datastream-publication-changes.md):
-- `linear_app_installs` holds envelope-encrypted secrets. It is not a member
-- of `datastream_publication`, so no manual-migrations or infrastructure
-- Datastream change is required.

-- CreateTable
CREATE TABLE "linear_app_installs" (
    "id" SERIAL NOT NULL,
    "organization_id" VARCHAR(64) NOT NULL,
    "client_id" VARCHAR(64) NOT NULL,
    "app_user_id" VARCHAR(64) NOT NULL,
    "access_token_enc" TEXT,
    "refresh_token_enc" TEXT,
    "key_version" VARCHAR(16),
    "token_expires_at" TIMESTAMPTZ(3),
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "installed_at" TIMESTAMPTZ(3) NOT NULL,
    "disabled_at" TIMESTAMPTZ(3),
    "disabled_reason" VARCHAR(32),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "linear_app_installs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "linear_app_installs_organization_id_client_id_key" ON "linear_app_installs"("organization_id", "client_id");
