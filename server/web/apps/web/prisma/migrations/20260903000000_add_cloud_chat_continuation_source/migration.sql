-- Persist continuation identity so warning-history fallback applies only to
-- chats repointed in place, never ordinary chats or explicit branch forks.
ALTER TABLE "cloud_chats"
ADD COLUMN "continued_from_core_session_id" TEXT;

-- Datastream: `cloud_chats` is absent from `datastream_publication`, so this
-- operational provenance column needs no manual publication migration or
-- external Datastream configuration change.
