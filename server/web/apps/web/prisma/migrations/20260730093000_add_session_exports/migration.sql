-- Private session bundles are intentionally excluded from datastream_publication.
-- They can contain private source and conversation data and have no analytics consumer.

-- CreateTable
CREATE TABLE "session_exports" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "title" VARCHAR(256) NOT NULL,
    "workspace_name" VARCHAR(256) NOT NULL,
    "workspace_type" VARCHAR(64) NOT NULL,
    "manifest_version" INTEGER NOT NULL,
    "app_version" VARCHAR(64) NOT NULL,
    "source_chat_id" VARCHAR(128) NOT NULL,
    "claude_session_id" VARCHAR(128),
    "codex_thread_id" VARCHAR(128),
    "repos" JSONB NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "bundle" BYTEA NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "owner_user_id" INTEGER NOT NULL,

    CONSTRAINT "session_exports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "session_exports_external_id_key" ON "session_exports"("external_id");

-- CreateIndex
CREATE INDEX "session_exports_owner_user_id_idx" ON "session_exports"("owner_user_id");

-- CreateIndex
CREATE INDEX "session_exports_updated_at_external_id_idx" ON "session_exports"("updated_at", "external_id");

-- AddForeignKey
ALTER TABLE "session_exports" ADD CONSTRAINT "session_exports_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
