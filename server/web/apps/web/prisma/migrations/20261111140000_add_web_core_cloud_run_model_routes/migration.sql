-- CAN-6375 (cloud pipelines CP-68): the model routes the web core issues to a
-- cloud run's model steps, by non-secret route id, so the LLM proxy can tag a
-- step's usage with its run, job, step and attempt. A new operational table
-- only; it is not published to Datastream.

CREATE TABLE "web_core_cloud_run_model_routes" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "route_id" VARCHAR(160) NOT NULL,
    "session_id" VARCHAR(128) NOT NULL,
    "operation_id" UUID NOT NULL,
    "route_session_id" VARCHAR(3072) NOT NULL,
    "job_id" VARCHAR(512) NOT NULL,
    "step_id" VARCHAR(512) NOT NULL,
    "attempt" INTEGER NOT NULL,
    "provider" VARCHAR(16) NOT NULL,
    "model" VARCHAR(512) NOT NULL,
    "released_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_cloud_run_model_routes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "web_core_cloud_run_model_routes_provider_check" CHECK ("provider" IN ('claude', 'codex')),
    CONSTRAINT "web_core_cloud_run_model_routes_attempt_check" CHECK ("attempt" >= 0)
);

CREATE UNIQUE INDEX "web_core_cloud_run_model_routes_external_id_key" ON "web_core_cloud_run_model_routes"("external_id");

CREATE UNIQUE INDEX "web_core_cloud_run_model_routes_route_id_key" ON "web_core_cloud_run_model_routes"("route_id");

CREATE INDEX "web_core_cloud_run_model_routes_session_idx" ON "web_core_cloud_run_model_routes"("operation_id", "route_session_id");
