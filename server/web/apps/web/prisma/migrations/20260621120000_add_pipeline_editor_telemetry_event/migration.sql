-- AlterEnum
-- Adds the embedded Pipeline Editor chat audit event to the web telemetry enum
-- so ingest of desktop `pipeline_editor` turns does not fail.
ALTER TYPE "TelemetryEventType" ADD VALUE 'PIPELINE_EDITOR';
