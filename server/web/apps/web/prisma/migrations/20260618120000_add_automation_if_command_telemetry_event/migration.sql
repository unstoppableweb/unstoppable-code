-- AlterEnum
-- Adds the desktop `automation_if_command_generation` audit event to the web
-- telemetry enum so ingest of that event type does not fail. Added in its own
-- migration: a new enum value cannot be referenced in the same transaction it
-- is created in.
ALTER TYPE "TelemetryEventType" ADD VALUE 'AUTOMATION_IF_COMMAND_GENERATION';
