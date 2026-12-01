-- CAN-6857 (cloud pipelines CP-32): a cloud run's wait keeps the step
-- deadline its first request carried, so a run parked and resumed on a new
-- incarnation times out when the step it waited in would have. Nullable: a
-- wait recorded before it has none.

ALTER TABLE "web_core_cloud_run_host_waits" ADD COLUMN "step_deadline_at" TIMESTAMP(3);
