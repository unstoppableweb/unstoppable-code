-- CAN-6857 (cloud pipelines CP-32): a cloud run's wait-for-agent-reply
-- steps, one per step attempt, so a wait keeps its bound turn, its reply
-- deadline and its answer across runner incarnations. A new operational table
-- only; it is not published to Datastream.

CREATE TABLE "web_core_cloud_run_host_waits" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "request_key" VARCHAR(128) NOT NULL,
    "project_id" VARCHAR(512) NOT NULL,
    "task_id" VARCHAR(512) NOT NULL,
    "chat_id" VARCHAR(512) NOT NULL,
    "message_id" VARCHAR(512),
    "turn_id" VARCHAR(512),
    "reply_deadline_at" TIMESTAMP(3) NOT NULL,
    "answer" JSONB,
    "answered_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_cloud_run_host_waits_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "web_core_cloud_run_host_waits_external_id_key" ON "web_core_cloud_run_host_waits"("external_id");

CREATE UNIQUE INDEX "web_core_cloud_run_host_waits_request_key" ON "web_core_cloud_run_host_waits"("operation_id", "request_key");

CREATE INDEX "web_core_cloud_run_host_waits_chat_idx" ON "web_core_cloud_run_host_waits"("chat_id", "answered_at");

CREATE INDEX "web_core_cloud_run_host_waits_run_idx" ON "web_core_cloud_run_host_waits"("operation_id", "answered_at");
