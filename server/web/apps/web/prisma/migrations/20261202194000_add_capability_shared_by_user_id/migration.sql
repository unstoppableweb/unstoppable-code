-- Record the member who shared each capability item into its current team or
-- organization audience atomically with ownership changes, and clear it when
-- returned to personal ownership or when that user is deleted.

-- AlterTable
ALTER TABLE "custom_agents" ADD COLUMN "shared_by_user_id" INTEGER;

-- AlterTable
ALTER TABLE "custom_skills" ADD COLUMN "shared_by_user_id" INTEGER;

-- AlterTable
ALTER TABLE "pipelines" ADD COLUMN "shared_by_user_id" INTEGER;

-- AlterTable
ALTER TABLE "shared_plugins" ADD COLUMN "shared_by_user_id" INTEGER;

-- CreateIndex
CREATE INDEX "custom_agents_shared_by_user_id_idx" ON "custom_agents"("shared_by_user_id");

-- CreateIndex
CREATE INDEX "custom_skills_shared_by_user_id_idx" ON "custom_skills"("shared_by_user_id");

-- CreateIndex
CREATE INDEX "pipelines_shared_by_user_id_idx" ON "pipelines"("shared_by_user_id");

-- CreateIndex
CREATE INDEX "shared_plugins_shared_by_user_id_idx" ON "shared_plugins"("shared_by_user_id");

-- AddForeignKey
ALTER TABLE "custom_agents" ADD CONSTRAINT "custom_agents_shared_by_user_id_fkey" FOREIGN KEY ("shared_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_skills" ADD CONSTRAINT "custom_skills_shared_by_user_id_fkey" FOREIGN KEY ("shared_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipelines" ADD CONSTRAINT "pipelines_shared_by_user_id_fkey" FOREIGN KEY ("shared_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_plugins" ADD CONSTRAINT "shared_plugins_shared_by_user_id_fkey" FOREIGN KEY ("shared_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
