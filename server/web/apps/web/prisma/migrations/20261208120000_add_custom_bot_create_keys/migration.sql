-- CreateTable
CREATE TABLE "custom_bot_create_keys" (
    "id" SERIAL NOT NULL,
    "created_by_user_id" INTEGER NOT NULL,
    "create_key" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "custom_bot_create_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "custom_bot_create_keys_created_by_user_id_create_key_key" ON "custom_bot_create_keys"("created_by_user_id", "create_key");

-- AddForeignKey
ALTER TABLE "custom_bot_create_keys" ADD CONSTRAINT "custom_bot_create_keys_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
