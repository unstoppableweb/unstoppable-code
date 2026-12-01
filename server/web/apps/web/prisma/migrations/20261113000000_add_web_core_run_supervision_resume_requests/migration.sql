-- CAN-6619 (cloud pipelines CP-19) part 5: a resume a person asked for a
-- paused cloud run that has no sandbox, kept on its supervision until the
-- supervisor resumes the run on a new incarnation. Additive: a nullable
-- column, null on every existing row.
--
-- PUBLICATION REVIEW: `web_core_run_supervisions` is operational state and is
-- not a member of `datastream_publication`, so no manual-migrations change is
-- required.

-- `resume_consumed` keeps the request id and caller of the last resume the
-- supervisor used, so a late replay of it is answered, not queued again.

-- AlterTable
ALTER TABLE "web_core_run_supervisions" ADD COLUMN "resume_request" JSONB,
ADD COLUMN "resume_consumed" JSONB;
