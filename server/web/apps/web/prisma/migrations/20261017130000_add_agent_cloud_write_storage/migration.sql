-- Private hosted MCP cloud-write admission, receipt and provenance storage.

CREATE TYPE "AgentCloudWriteReceiptStatus" AS ENUM ('PENDING', 'COMPLETED');
CREATE TYPE "AgentCloudTurnProvenanceKind" AS ENUM ('CREATE', 'FOLLOW_UP');

CREATE TABLE "agent_connection_task_admissions" (
    "id" SERIAL NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "tool_name" TEXT NOT NULL,
    "operation_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_connection_task_admissions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_connection_task_admissions_tool_name_check" CHECK (length("tool_name") BETWEEN 1 AND 64),
    CONSTRAINT "agent_connection_task_admissions_operation_key_check" CHECK (length("operation_key") BETWEEN 1 AND 128)
);

CREATE TABLE "agent_connection_call_windows" (
    "id" SERIAL NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "window_start" TIMESTAMPTZ(3) NOT NULL,
    "count" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_connection_call_windows_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_connection_call_windows_count_check" CHECK ("count" >= 0)
);

CREATE TABLE "agent_cloud_write_receipts" (
    "id" SERIAL NOT NULL,
    "agent_connection_id" INTEGER NOT NULL,
    "tool_name" TEXT NOT NULL,
    "operation_key" TEXT NOT NULL,
    "arguments_hash" CHAR(64) NOT NULL,
    "claim_token" UUID NOT NULL,
    "status" "AgentCloudWriteReceiptStatus" NOT NULL DEFAULT 'PENDING',
    "result_json" JSONB,
    "claimed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_cloud_write_receipts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_cloud_write_receipts_arguments_hash_lower_hex64_check" CHECK ("arguments_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "agent_cloud_write_receipts_operation_key_check" CHECK (length("operation_key") BETWEEN 1 AND 128),
    CONSTRAINT "agent_cloud_write_receipts_result_json_size_check" CHECK ("result_json" IS NULL OR octet_length("result_json"::text) <= 16384),
    CONSTRAINT "agent_cloud_write_receipts_completed_result_check" CHECK ("status" <> 'COMPLETED' OR ("result_json" IS NOT NULL AND "completed_at" IS NOT NULL))
);

CREATE TABLE "agent_cloud_turn_provenance" (
    "id" SERIAL NOT NULL,
    "cloud_chat_id" INTEGER NOT NULL,
    "client_request_id" UUID NOT NULL,
    "kind" "AgentCloudTurnProvenanceKind" NOT NULL,
    "connection_external_id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "client_name" TEXT NOT NULL,
    "client_verified" BOOLEAN NOT NULL,
    "request_id" TEXT NOT NULL,
    "core_session_id" TEXT NOT NULL,
    "core_turn_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_cloud_turn_provenance_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "agent_cloud_turn_provenance_client_name_check" CHECK (length("client_name") BETWEEN 1 AND 120),
    CONSTRAINT "agent_cloud_turn_provenance_request_id_check" CHECK (length("request_id") BETWEEN 1 AND 128),
    CONSTRAINT "agent_cloud_turn_provenance_core_turn_id_check" CHECK ("core_turn_id" IS NULL OR length("core_turn_id") BETWEEN 1 AND 256)
);

CREATE UNIQUE INDEX "agent_connection_task_admissions_agent_connection_id_tool_n_key" ON "agent_connection_task_admissions"("agent_connection_id", "tool_name", "operation_key");
CREATE INDEX "agent_connection_task_admissions_agent_connection_id_create_idx" ON "agent_connection_task_admissions"("agent_connection_id", "created_at");

CREATE UNIQUE INDEX "agent_connection_call_windows_agent_connection_id_window_st_key" ON "agent_connection_call_windows"("agent_connection_id", "window_start");

CREATE UNIQUE INDEX "agent_cloud_write_receipts_agent_connection_id_tool_name_op_key" ON "agent_cloud_write_receipts"("agent_connection_id", "tool_name", "operation_key");
CREATE INDEX "agent_cloud_write_receipts_created_at_idx" ON "agent_cloud_write_receipts"("created_at");

CREATE UNIQUE INDEX "agent_cloud_turn_provenance_cloud_chat_id_client_request_id_key" ON "agent_cloud_turn_provenance"("cloud_chat_id", "client_request_id");
CREATE INDEX "agent_cloud_turn_provenance_cloud_chat_id_kind_idx" ON "agent_cloud_turn_provenance"("cloud_chat_id", "kind");
CREATE INDEX "agent_cloud_turn_provenance_connection_external_id_idx" ON "agent_cloud_turn_provenance"("connection_external_id");

ALTER TABLE "agent_cloud_turn_provenance" ADD CONSTRAINT "agent_cloud_turn_provenance_cloud_chat_id_fkey" FOREIGN KEY ("cloud_chat_id") REFERENCES "cloud_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agent_cloud_turn_provenance" ADD CONSTRAINT "agent_cloud_turn_provenance_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agent_connection_task_admissions" ADD CONSTRAINT "agent_connection_task_admissions_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agent_connection_call_windows" ADD CONSTRAINT "agent_connection_call_windows_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agent_cloud_write_receipts" ADD CONSTRAINT "agent_cloud_write_receipts_agent_connection_id_fkey" FOREIGN KEY ("agent_connection_id") REFERENCES "agent_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
