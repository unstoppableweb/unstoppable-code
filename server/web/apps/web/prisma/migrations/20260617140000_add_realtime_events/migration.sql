-- CreateTable
CREATE TABLE "realtime_events" (
    "id" SERIAL NOT NULL,
    "event_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "owner_type" "TelemetryOwnerType" NOT NULL DEFAULT 'USER',
    "owner_user_id" INTEGER,
    "owner_organization_team_id" INTEGER,
    "owner_organization_id" INTEGER,

    CONSTRAINT "realtime_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "realtime_events_event_id_key" ON "realtime_events"("event_id");

-- CreateIndex
CREATE INDEX "realtime_owner_user_id_idx" ON "realtime_events"("owner_type", "owner_user_id", "id");

-- CreateIndex
CREATE INDEX "realtime_owner_team_id_idx" ON "realtime_events"("owner_type", "owner_organization_team_id", "id");

-- CreateIndex
CREATE INDEX "realtime_owner_org_id_idx" ON "realtime_events"("owner_type", "owner_organization_id", "id");
