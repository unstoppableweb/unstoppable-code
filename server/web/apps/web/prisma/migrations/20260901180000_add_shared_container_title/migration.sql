-- shared_containers remains intentionally excluded from datastream_publication;
-- this low-sensitivity label does not change that authorization-state decision.
ALTER TABLE "shared_containers"
ADD COLUMN "title" VARCHAR(256) NOT NULL DEFAULT 'Shared container';

-- Preserve the exact staging request so title participates in idempotency.
ALTER TABLE "shared_container_staging_sessions"
ADD COLUMN "title" VARCHAR(256) NOT NULL DEFAULT 'Shared container';
