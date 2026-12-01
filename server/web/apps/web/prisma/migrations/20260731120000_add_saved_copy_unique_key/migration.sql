-- Race-safe idempotency key for saved copies (concurrent Save clicks).
-- Postgres treats NULLs as distinct, so ordinary skills (NULL lineage
-- columns) never conflict; only a duplicate save of the same pinned version
-- by the same user collides.

-- CreateIndex
CREATE UNIQUE INDEX "custom_skills_saved_copy_identity_key" ON "custom_skills"("owner_user_id", "saved_from_skill_id", "saved_from_content_hash");
