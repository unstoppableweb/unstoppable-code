-- Product activity is an append-only, internal analytics table and therefore
-- intentionally has no external_id. dedupe_key is operational and is excluded
-- from the separately coordinated Datastream publication migration.

CREATE TYPE "ProductActivityEventType" AS ENUM ('CLOUD_CHAT_TURN', 'DESKTOP_CHAT_TURN');

CREATE TYPE "ProductActivitySurface" AS ENUM ('WEB', 'MOBILE', 'DESKTOP', 'OTHER');

CREATE TYPE "ProductActivitySurfaceSource" AS ENUM ('HEADER', 'INFERRED', 'INGEST');

CREATE TABLE "product_activity_events" (
    "id" BIGSERIAL NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "event_type" "ProductActivityEventType" NOT NULL,
    "surface" "ProductActivitySurface" NOT NULL,
    "surface_source" "ProductActivitySurfaceSource" NOT NULL,
    "client_version" VARCHAR(32),
    "user_id" INTEGER,
    "organization_id" INTEGER,
    "actor_is_owner" BOOLEAN NOT NULL,
    "actor_is_guest" BOOLEAN NOT NULL,
    "dedupe_key" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_activity_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "product_activity_events_dedupe_key_key"
ON "product_activity_events"("dedupe_key");

CREATE INDEX "product_activity_events_user_id_occurred_at_idx"
ON "product_activity_events"("user_id", "occurred_at");

CREATE INDEX "product_activity_events_organization_id_occurred_at_idx"
ON "product_activity_events"("organization_id", "occurred_at");

ALTER TABLE "product_activity_events"
ADD CONSTRAINT "product_activity_events_user_id_fkey"
FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "product_activity_events"
ADD CONSTRAINT "product_activity_events_organization_id_fkey"
FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
