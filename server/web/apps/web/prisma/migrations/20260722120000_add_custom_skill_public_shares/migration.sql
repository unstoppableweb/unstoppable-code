-- CreateTable
CREATE TABLE "custom_skill_public_shares" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "skill_id" INTEGER NOT NULL,
    "pinned_raw_skill" TEXT NOT NULL,
    "pinned_content_hash" VARCHAR(64) NOT NULL,
    "pinned_name" VARCHAR(128) NOT NULL,
    "pinned_description" TEXT NOT NULL DEFAULT '',
    "published_by_user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "custom_skill_public_shares_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "custom_skill_public_shares_external_id_key" ON "custom_skill_public_shares"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "custom_skill_public_shares_skill_id_key" ON "custom_skill_public_shares"("skill_id");

-- CreateIndex
CREATE INDEX "custom_skill_public_shares_published_by_user_id_idx" ON "custom_skill_public_shares"("published_by_user_id");

-- AddForeignKey
ALTER TABLE "custom_skill_public_shares" ADD CONSTRAINT "custom_skill_public_shares_skill_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "custom_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_skill_public_shares" ADD CONSTRAINT "custom_skill_public_shares_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
