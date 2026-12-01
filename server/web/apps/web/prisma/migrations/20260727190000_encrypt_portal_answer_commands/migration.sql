ALTER TABLE "portal_commands"
ADD COLUMN "encrypted_payload" TEXT,
ADD COLUMN "payload_key_version" VARCHAR(32);

-- Commands created before encrypted payload delivery may contain raw answers.
-- Preserve queued/delivered rows during the staged rolling deployment so both
-- the previous and current release can finish in-flight commands. The current
-- release accepts these legacy rows and the independent expiry sweep scrubs
-- them after acknowledgement or expiry. Terminal legacy rows are safe to
-- tombstone immediately.
UPDATE "portal_commands"
SET
  "payload" = '{"kind":"scrubbed.portal_command_payload"}'::jsonb
WHERE
  "type" = 'portal.chat.answer_question'
  AND "status" NOT IN ('QUEUED', 'DELIVERED');
