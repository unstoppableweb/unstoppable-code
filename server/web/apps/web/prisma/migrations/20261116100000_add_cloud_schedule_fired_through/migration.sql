-- CAN-6917 (cloud pipelines CP-47): the single-fire guard of a schedule that
-- moves between a desktop and the cloud. `fired_through` is the latest slot
-- instant fired anywhere: the last one the desktop fired before the move,
-- then each one the cloud fires. The scheduler never fires a slot at or
-- before it, and a desktop taking the schedule back fires only after it.
-- Operational state only; not published to Datastream.

-- AlterTable
ALTER TABLE "cloud_workflow_schedules" ADD COLUMN     "fired_through" TIMESTAMP(3);

-- Backfill: a schedule that already fired keeps what it fired: the latest
-- slot of its recorded firings, or its last firing time (no earlier than
-- that slot, so the slot never fires again). Never its current trigger: a
-- one-time schedule moved to a later time after it fired must still fire.
-- GREATEST skips the ones a schedule doesn't have.
UPDATE "cloud_workflow_schedules" s
   SET "fired_through" = GREATEST(
         s."last_fired_at",
         (SELECT max(((f."launch" -> 'slot' ->> 'at')::timestamptz) AT TIME ZONE 'UTC')
            FROM "web_core_cloud_schedule_firings" f
           WHERE f."schedule_id" = s."external_id"))
 WHERE s."last_fired_slot" IS NOT NULL
    OR EXISTS (SELECT 1 FROM "web_core_cloud_schedule_firings" f
                WHERE f."schedule_id" = s."external_id");
