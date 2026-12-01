CREATE TABLE "automation_public_shares" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "pinned_automation" JSONB NOT NULL,
    "pinned_content_hash" VARCHAR(64) NOT NULL,
    "pinned_name" VARCHAR(200) NOT NULL,
    "pinned_description" TEXT NOT NULL DEFAULT '',
    "pinned_trigger_kind" VARCHAR(20) NOT NULL,
    "pinned_action_type" VARCHAR(40) NOT NULL,
    "automation_id" INTEGER NOT NULL,
    "published_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "view_count" INTEGER NOT NULL DEFAULT 0,
    "install_count" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "automation_public_shares_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "automation_public_shares_external_id_key" ON "automation_public_shares"("external_id");
CREATE UNIQUE INDEX "automation_public_shares_automation_id_key" ON "automation_public_shares"("automation_id");
CREATE INDEX "automation_public_shares_published_by_user_id_idx" ON "automation_public_shares"("published_by_user_id");
CREATE INDEX "automation_public_shares_pinned_name_idx" ON "automation_public_shares"("pinned_name");
CREATE INDEX "automation_public_shares_popularity_idx" ON "automation_public_shares"("view_count", "updated_at", "external_id");

ALTER TABLE "automation_public_shares" ADD CONSTRAINT "automation_public_shares_automation_id_fkey" FOREIGN KEY ("automation_id") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "automation_public_shares" ADD CONSTRAINT "automation_public_shares_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
