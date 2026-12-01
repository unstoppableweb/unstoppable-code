-- Capability-link authorization state is intentionally excluded from
-- datastream_publication with the rest of shared_container_* authorization.
-- No manual publication or external Datastream change is required.

CREATE TYPE "SharedContainerLinkAudience" AS ENUM ('ANYONE', 'ORGANIZATION');

ALTER TABLE "shared_containers"
ADD COLUMN "link_join_count" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "shared_container_links" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "container_id" INTEGER NOT NULL,
    "token" VARCHAR(43) NOT NULL,
    "audience" "SharedContainerLinkAudience" NOT NULL,
    "organization_id" INTEGER,
    "created_by_user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_links_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_links_audience_organization_check"
      CHECK (("audience" = 'ORGANIZATION'::"SharedContainerLinkAudience") = ("organization_id" IS NOT NULL))
);

CREATE UNIQUE INDEX "shared_container_links_external_id_key"
ON "shared_container_links"("external_id");
CREATE UNIQUE INDEX "shared_container_links_container_id_key"
ON "shared_container_links"("container_id");
CREATE UNIQUE INDEX "shared_container_links_token_key"
ON "shared_container_links"("token");
CREATE INDEX "shared_container_links_organization_id_idx"
ON "shared_container_links"("organization_id");
CREATE INDEX "shared_container_links_created_by_user_id_idx"
ON "shared_container_links"("created_by_user_id");

ALTER TABLE "shared_container_links"
ADD CONSTRAINT "shared_container_links_container_id_fkey"
FOREIGN KEY ("container_id") REFERENCES "shared_containers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_links_container_id_organization_id_fkey"
FOREIGN KEY ("container_id", "organization_id") REFERENCES "shared_containers"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_links_created_by_user_id_fkey"
FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "shared_container_grants"
ADD COLUMN "via_link_id" INTEGER;

CREATE INDEX "shared_container_grants_via_link_id_idx"
ON "shared_container_grants"("via_link_id");

ALTER TABLE "shared_container_grants"
ADD CONSTRAINT "shared_container_grants_via_link_id_fkey"
FOREIGN KEY ("via_link_id") REFERENCES "shared_container_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;
