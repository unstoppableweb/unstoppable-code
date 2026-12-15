-- CAN-7661: the account a person chose for "All projects" in Personal or one
-- organization, per connector, and what each project took from such a choice.
-- Additive: no claim exists yet, so nothing is backfilled.
CREATE TABLE "mcp_scope_accounts" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "server_key" TEXT NOT NULL,
    "scope_key" TEXT NOT NULL,
    "connection_id" INTEGER NOT NULL,
    "claim_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_scope_accounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "mcp_scope_accounts_user_id_server_key_scope_key_key"
    ON "mcp_scope_accounts"("user_id", "server_key", "scope_key");

CREATE INDEX "mcp_scope_accounts_connection_id_idx"
    ON "mcp_scope_accounts"("connection_id");

ALTER TABLE "mcp_scope_accounts"
    ADD CONSTRAINT "mcp_scope_accounts_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mcp_scope_accounts"
    ADD CONSTRAINT "mcp_scope_accounts_connection_id_fkey"
    FOREIGN KEY ("connection_id") REFERENCES "mcp_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "cloud_workspaces" ADD COLUMN "mcp_scope_fills" JSONB;
