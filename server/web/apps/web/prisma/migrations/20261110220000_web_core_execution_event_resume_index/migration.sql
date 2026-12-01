-- CAN-6170 (cloud pipelines CP-20): find the last event a runner recorded
-- under a lease epoch, where its reopened event stream resumes. An index on
-- the unpublished web_core_execution_events table only.

CREATE INDEX "web_core_execution_events_resume_idx" ON "web_core_execution_events"("delegation_id", "lease_epoch", "source_runtime", "sequence" DESC);
