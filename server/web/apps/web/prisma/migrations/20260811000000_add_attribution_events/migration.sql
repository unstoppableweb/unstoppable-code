-- CreateTable
CREATE TABLE "page_visit_attribution_events" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "anonymous_dedupe_key" UUID NOT NULL,
    "brand_id" VARCHAR(64) NOT NULL,
    "source" VARCHAR(128) NOT NULL,
    "campaign_code" VARCHAR(128),
    "landing_path" VARCHAR(512) NOT NULL,
    "referrer_host" VARCHAR(253),
    "visited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_visit_attribution_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "download_attribution_events" (
    "id" BIGSERIAL NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "brand_id" VARCHAR(64) NOT NULL,
    "platform" VARCHAR(32) NOT NULL,
    "surface" VARCHAR(32) NOT NULL,
    "user_id" INTEGER,
    "page_visit_attribution_event_id" BIGINT,
    "anonymous_dedupe_key" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "download_attribution_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signup_attribution_events" (
    "id" BIGSERIAL NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "brand_id" VARCHAR(64) NOT NULL,
    "provider_id" VARCHAR(64) NOT NULL,
    "user_id" INTEGER,
    "page_visit_attribution_event_id" BIGINT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signup_attribution_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "page_visit_attribution_events_external_id_key" ON "page_visit_attribution_events"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "page_visit_attribution_events_anon_dedupe_key" ON "page_visit_attribution_events"("anonymous_dedupe_key");

-- CreateIndex
CREATE INDEX "page_visit_attribution_events_brand_id_visited_at_idx" ON "page_visit_attribution_events"("brand_id", "visited_at");

-- CreateIndex
CREATE INDEX "page_visit_attr_brand_source_campaign_visited_idx" ON "page_visit_attribution_events"("brand_id", "source", "campaign_code", "visited_at");

-- CreateIndex
CREATE INDEX "download_attribution_events_brand_id_occurred_at_idx" ON "download_attribution_events"("brand_id", "occurred_at");

-- CreateIndex
CREATE INDEX "download_attribution_events_user_id_occurred_at_idx" ON "download_attribution_events"("user_id", "occurred_at");

-- CreateIndex
CREATE INDEX "download_attr_events_visit_event_occurred_idx" ON "download_attribution_events"("page_visit_attribution_event_id", "occurred_at");

-- CreateIndex
CREATE UNIQUE INDEX "download_attribution_events_anon_dedupe_key" ON "download_attribution_events"("anonymous_dedupe_key");

-- CreateIndex
CREATE UNIQUE INDEX "signup_attribution_events_user_id_key" ON "signup_attribution_events"("user_id");

-- CreateIndex
CREATE INDEX "signup_attribution_events_brand_id_occurred_at_idx" ON "signup_attribution_events"("brand_id", "occurred_at");

-- CreateIndex
CREATE INDEX "signup_attribution_events_page_visit_attribution_event_id_idx" ON "signup_attribution_events"("page_visit_attribution_event_id");

-- AddForeignKey
ALTER TABLE "download_attribution_events" ADD CONSTRAINT "download_attribution_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "download_attribution_events" ADD CONSTRAINT "download_attr_events_visit_event_fkey" FOREIGN KEY ("page_visit_attribution_event_id") REFERENCES "page_visit_attribution_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "signup_attribution_events" ADD CONSTRAINT "signup_attribution_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "signup_attribution_events" ADD CONSTRAINT "signup_attribution_events_page_visit_attribution_event_id_fkey" FOREIGN KEY ("page_visit_attribution_event_id") REFERENCES "page_visit_attribution_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
