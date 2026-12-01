ALTER TYPE "ShareEventEntityType" ADD VALUE 'AGENT';

CREATE TABLE "custom_agent_public_shares" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "pinned_agent" JSONB NOT NULL,
    "pinned_content_hash" VARCHAR(64) NOT NULL,
    "pinned_name" VARCHAR(200) NOT NULL,
    "pinned_base_model" VARCHAR(200) NOT NULL,
    "agent_id" INTEGER NOT NULL,
    "published_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "custom_agent_public_shares_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "custom_agent_public_shares_external_id_key" ON "custom_agent_public_shares"("external_id");
CREATE UNIQUE INDEX "custom_agent_public_shares_agent_id_key" ON "custom_agent_public_shares"("agent_id");
CREATE INDEX "custom_agent_public_shares_published_by_user_id_idx" ON "custom_agent_public_shares"("published_by_user_id");
CREATE INDEX "custom_agent_public_shares_pinned_name_idx" ON "custom_agent_public_shares"("pinned_name");
CREATE INDEX "custom_agent_public_shares_pinned_base_model_idx" ON "custom_agent_public_shares"("pinned_base_model");

ALTER TABLE "custom_agent_public_shares" ADD CONSTRAINT "custom_agent_public_shares_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "custom_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "custom_agent_public_shares" ADD CONSTRAINT "custom_agent_public_shares_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
