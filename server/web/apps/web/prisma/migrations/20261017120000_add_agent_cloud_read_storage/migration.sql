-- Private server-side cloud-read cursors and opaque entity identities; never published.

CREATE TYPE "AgentCloudEntityKind" AS ENUM ('FILE', 'REPOSITORY');

CREATE TABLE "agent_tool_cursors" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "tool_name" VARCHAR(46) NOT NULL,
    "binding_hash" CHAR(64) NOT NULL,
    "payload" JSONB NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_tool_cursors_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_tool_cursors_tool_name_check" CHECK ("tool_name" ~ '^[a-z][a-z0-9_]{0,45}$'),
    CONSTRAINT "agent_tool_cursors_binding_hash_lower_hex64_check" CHECK ("binding_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "agent_tool_cursors_payload_size_check" CHECK (pg_column_size("payload") <= 524288)
);

CREATE TABLE "agent_cloud_entity_identities" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "entity_kind" "AgentCloudEntityKind" NOT NULL,
    "parent_namespace" VARCHAR(64) NOT NULL,
    "local_id" VARCHAR(2048) NOT NULL,
    "qualified_local_id_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_cloud_entity_identities_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_cloud_entity_identities_parent_check" CHECK (length("parent_namespace") > 0),
    CONSTRAINT "agent_cloud_entity_identities_local_check" CHECK (length("local_id") > 0),
    CONSTRAINT "agent_cloud_entity_identities_hash_hex_check" CHECK ("qualified_local_id_hash" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "agent_tool_cursors_external_id_key" ON "agent_tool_cursors"("external_id");
CREATE INDEX "agent_tool_cursors_connection_tool_idx" ON "agent_tool_cursors"("agent_connection_id", "tool_name");
CREATE INDEX "agent_tool_cursors_expiry_idx" ON "agent_tool_cursors"("expires_at");

CREATE UNIQUE INDEX "agent_cloud_entity_identities_external_id_key" ON "agent_cloud_entity_identities"("external_id");
CREATE UNIQUE INDEX "agent_cloud_entity_identities_user_kind_local_hash_uq" ON "agent_cloud_entity_identities"("user_id", "entity_kind", "qualified_local_id_hash");

ALTER TABLE "agent_tool_cursors" ADD CONSTRAINT "agent_tool_cursors_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agent_cloud_entity_identities" ADD CONSTRAINT "agent_cloud_entity_identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
