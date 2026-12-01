-- Operational throttle state, intentionally excluded from datastream_publication.
-- One row per user; deletion follows the user. Apply before deploying callers.
-- UPSERT consumes sequence values per request, so use a 64-bit sequence.
CREATE TABLE "memory_search_rate_limits" (
  "id" BIGSERIAL PRIMARY KEY,
  "user_id" INTEGER NOT NULL UNIQUE REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "window_started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "request_count" INTEGER NOT NULL DEFAULT 1 CHECK (request_count > 0),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
