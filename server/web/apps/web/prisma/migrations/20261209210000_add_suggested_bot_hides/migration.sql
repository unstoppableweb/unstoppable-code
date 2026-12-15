-- CreateTable
CREATE TABLE "suggested_bot_hides" (
 "id" SERIAL NOT NULL,
 "user_id" INTEGER NOT NULL,
 "organization_id" INTEGER NOT NULL,
 "custom_bot_id" INTEGER NOT NULL,
 "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "suggested_bot_hides_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "suggested_bot_hides_member_bot_key" ON "suggested_bot_hides"("user_id", "organization_id", "custom_bot_id");
CREATE INDEX "suggested_bot_hides_organization_id_idx" ON "suggested_bot_hides"("organization_id");
CREATE INDEX "suggested_bot_hides_custom_bot_id_idx" ON "suggested_bot_hides"("custom_bot_id");
ALTER TABLE "suggested_bot_hides" ADD CONSTRAINT "suggested_bot_hides_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "suggested_bot_hides" ADD CONSTRAINT "suggested_bot_hides_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "suggested_bot_hides" ADD CONSTRAINT "suggested_bot_hides_custom_bot_id_fkey" FOREIGN KEY ("custom_bot_id") REFERENCES "custom_bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
