-- Add durable source/version lineage for private copies saved from public skill
-- shares. Both columns are nullable so existing skills remain valid.
--
-- Datastream: public.custom_skills is published as a whole table (without an
-- explicit column list), so the publication baseline and dated manual
-- migrations require no change for these additive columns. The external
-- Datastream table/column configuration still requires an infrastructure-side
-- assessment before consumers rely on the new lineage fields.

-- AlterTable
ALTER TABLE "custom_skills"
ADD COLUMN "saved_from_skill_id" INTEGER,
ADD COLUMN "saved_from_content_hash" VARCHAR(64);

-- CreateIndex
CREATE INDEX "custom_skills_saved_from_skill_id_idx" ON "custom_skills"("saved_from_skill_id");

-- AddForeignKey
ALTER TABLE "custom_skills"
ADD CONSTRAINT "custom_skills_saved_from_skill_id_fkey"
FOREIGN KEY ("saved_from_skill_id") REFERENCES "custom_skills"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
