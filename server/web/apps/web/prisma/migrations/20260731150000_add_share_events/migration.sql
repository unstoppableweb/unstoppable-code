-- CreateEnum
CREATE TYPE "ShareEventEntityType" AS ENUM ('SKILL');

-- CreateEnum
CREATE TYPE "ShareEventType" AS ENUM ('PUBLISHED', 'REVOKED', 'VIEWED', 'SAVED');

-- CreateEnum
CREATE TYPE "ShareEventSurface" AS ENUM ('API', 'WEB');

-- CreateEnum
CREATE TYPE "ShareEventAudience" AS ENUM ('PUBLIC');

-- CreateTable
CREATE TABLE "share_events" (
    "id" SERIAL NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "entity_type" "ShareEventEntityType" NOT NULL,
    "event_type" "ShareEventType" NOT NULL,
    "surface" "ShareEventSurface" NOT NULL,
    "audience" "ShareEventAudience" NOT NULL,
    "entity_external_id" UUID NOT NULL,
    "skill_id" INTEGER,
    "actor_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "share_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "share_events_entity_type_event_type_occurred_at_idx" ON "share_events"("entity_type", "event_type", "occurred_at");

-- CreateIndex
CREATE INDEX "share_events_entity_external_id_occurred_at_idx" ON "share_events"("entity_external_id", "occurred_at");

-- CreateIndex
CREATE INDEX "share_events_skill_id_idx" ON "share_events"("skill_id");

-- CreateIndex
CREATE INDEX "share_events_actor_user_id_idx" ON "share_events"("actor_user_id");

-- AddForeignKey
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_skill_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "custom_skills"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
