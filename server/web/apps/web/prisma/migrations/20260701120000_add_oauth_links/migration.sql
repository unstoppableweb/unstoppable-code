-- CreateTable
CREATE TABLE "oauth_links" (
    "id" SERIAL NOT NULL,
    "provider" VARCHAR(64) NOT NULL,
    "provider_account_id" VARCHAR(256),
    "provider_email" VARCHAR(256),
    "scope" TEXT,
    "access_token_enc" TEXT,
    "refresh_token_enc" TEXT,
    "token_key_version" VARCHAR(32),
    "expires_at" TIMESTAMP(3),
    "last_error" TEXT,
    "connected_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" INTEGER NOT NULL,

    CONSTRAINT "oauth_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "oauth_links_user_id_idx" ON "oauth_links"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_links_user_id_provider_key" ON "oauth_links"("user_id", "provider");

-- AddForeignKey
ALTER TABLE "oauth_links" ADD CONSTRAINT "oauth_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
