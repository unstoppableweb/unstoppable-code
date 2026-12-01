-- Rows written by old replicas retain the false default because those replicas
-- project synchronously before acknowledging. New replicas explicitly write
-- true and only those rows enter the asynchronous projector. This makes a
-- rolling deployment safe without requiring coordinated replica shutdown.
ALTER TABLE "portal_events"
ADD COLUMN "requires_async_projection" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "portal_event_projection_cursors" (
  "id" SERIAL NOT NULL,
  "session_id" INTEGER NOT NULL,
  "last_projected_event_id" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "portal_event_projection_cursors_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "portal_event_projection_cursors_session_id_key"
ON "portal_event_projection_cursors"("session_id");

-- Events that predate this migration were projected synchronously before their
-- acknowledgement. Start the cursor at that durable prefix so the async worker
-- never replays their non-idempotent side effects.
INSERT INTO "portal_event_projection_cursors" (
  "session_id",
  "last_projected_event_id"
)
SELECT
  "session"."id",
  COALESCE("event_prefix"."last_projected_event_id", 0)
FROM "portal_sessions" AS "session"
LEFT JOIN (
  SELECT
    "session_id",
    MAX("id") AS "last_projected_event_id"
  FROM "portal_events"
  GROUP BY "session_id"
) AS "event_prefix"
ON "event_prefix"."session_id" = "session"."id";

ALTER TABLE "portal_event_projection_cursors"
ADD CONSTRAINT "portal_event_projection_cursors_session_id_fkey"
FOREIGN KEY ("session_id") REFERENCES "portal_sessions"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
