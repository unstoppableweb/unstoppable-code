-- CAN-6881 (cloud pipelines CP-52): bill cloud run sandboxes to their run.
--
-- `web_core_cloud_run_sandboxes` records each run sandbox the run supervisor
-- created, so the sandbox settlement sweep, which reads Core's usage by
-- sandbox id once a sandbox stops, bills its compute to the run's owner and
-- tags the debit with the run. A new operational table only, deleted with its
-- run; it is not published to Datastream.

CREATE TABLE "web_core_cloud_run_sandboxes" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "core_sandbox_id" UUID NOT NULL,
    "operation_id" INTEGER NOT NULL,
    "incarnation" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_cloud_run_sandboxes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "web_core_cloud_run_sandboxes_external_id_key" ON "web_core_cloud_run_sandboxes"("external_id");

CREATE UNIQUE INDEX "web_core_cloud_run_sandboxes_core_sandbox_id_key" ON "web_core_cloud_run_sandboxes"("core_sandbox_id");

CREATE INDEX "web_core_cloud_run_sandboxes_operation_id_idx" ON "web_core_cloud_run_sandboxes"("operation_id");

ALTER TABLE "web_core_cloud_run_sandboxes" ADD CONSTRAINT "web_core_cloud_run_sandboxes_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The web core reads a cloud run's cost (`core.cost.cloudRun.get`) and the
-- run supervisor its spend from the USAGE rows charged to it: its model calls
-- by session (`ai_credit_ledger_entries_cloud_chat_session_idx`) and its
-- sandbox compute by the run the settlement sweep names in the row's
-- metadata. Partial on that reason and keyed on the run alone, as the session
-- index is. Prisma cannot express an index on a JSON expression, so it lives
-- here; schema.prisma lists it as known drift.
CREATE INDEX IF NOT EXISTS "ai_credit_ledger_entries_cloud_run_idx"
  ON "ai_credit_ledger_entries" ((metadata->>'cloudRunOperationId'))
  WHERE "reason" = 'cloud_sandbox_usage';
