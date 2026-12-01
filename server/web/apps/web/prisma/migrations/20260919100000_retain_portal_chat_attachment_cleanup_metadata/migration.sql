-- Portal attachment rows are the only durable pointers to their private
-- objects. Keep them available to the expiry sweep when a parent session or
-- user is deleted; the scalar ids remain useful for ownership checks while the
-- parent exists.
ALTER TABLE "portal_chat_attachments"
  DROP CONSTRAINT "portal_chat_attachments_session_id_fkey";

ALTER TABLE "portal_chat_attachments"
  DROP CONSTRAINT "portal_chat_attachments_user_id_fkey";
