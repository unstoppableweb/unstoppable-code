-- AddColumn
ALTER TABLE "workspace_template_shares"
ADD COLUMN "client_publication_key" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "workspace_template_shares_created_by_user_id_client_publication_key_key"
ON "workspace_template_shares"("created_by_user_id", "client_publication_key");
