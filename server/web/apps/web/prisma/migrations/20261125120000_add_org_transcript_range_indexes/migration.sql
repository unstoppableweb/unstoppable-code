-- Organization transcripts: index key selection, partial indexes per owner arm
-- of the selection rule (qualifyingBodySql in
-- apps/web/src/lib/org-transcripts/session-selection.ts). Each WHERE matches
-- that rule clause for clause; change both together.
--   *_qualifying_completed_idx: the range scan; trailing columns cover the
--     filter-option scans (created_by_user_id, model).
--   *_qualifying_session_idx: the whole-session sort key of each in-range
--     session (last activity, canonical id, model filter), index-only.
--
-- Plain index builds block writes on transcript_turns. Prebuild all four
-- CONCURRENTLY before deploy and verify pg_get_indexdef, indisvalid and
-- indisready: IF NOT EXISTS only checks the name. See
-- docs/organization-transcripts.md#performance.

CREATE INDEX IF NOT EXISTS "tt_org_qualifying_completed_idx"
  ON "transcript_turns"("owner_organization_id", "completed_at", "worktree_id",
                        "client_chat_id", "created_by_user_id", "model")
  WHERE "owner_type" = 'ORGANIZATION' AND "client_chat_id" IS NOT NULL
    AND "completed_at" IS NOT NULL AND "client_turn_id" NOT LIKE 'helper:%'
    AND ("encrypted_body" IS NOT NULL OR "body_archive_key" IS NOT NULL);

CREATE INDEX IF NOT EXISTS "tt_team_qualifying_completed_idx"
  ON "transcript_turns"("owner_organization_team_id", "completed_at", "worktree_id",
                        "client_chat_id", "created_by_user_id", "model")
  WHERE "owner_type" = 'TEAM' AND "client_chat_id" IS NOT NULL
    AND "completed_at" IS NOT NULL AND "client_turn_id" NOT LIKE 'helper:%'
    AND ("encrypted_body" IS NOT NULL OR "body_archive_key" IS NOT NULL);

CREATE INDEX IF NOT EXISTS "tt_org_qualifying_session_idx"
  ON "transcript_turns"("owner_organization_id", "worktree_id", "client_chat_id",
                        "completed_at", "id", "model")
  WHERE "owner_type" = 'ORGANIZATION' AND "client_chat_id" IS NOT NULL
    AND "completed_at" IS NOT NULL AND "client_turn_id" NOT LIKE 'helper:%'
    AND ("encrypted_body" IS NOT NULL OR "body_archive_key" IS NOT NULL);

CREATE INDEX IF NOT EXISTS "tt_team_qualifying_session_idx"
  ON "transcript_turns"("owner_organization_team_id", "worktree_id", "client_chat_id",
                        "completed_at", "id", "model")
  WHERE "owner_type" = 'TEAM' AND "client_chat_id" IS NOT NULL
    AND "completed_at" IS NOT NULL AND "client_turn_id" NOT LIKE 'helper:%'
    AND ("encrypted_body" IS NOT NULL OR "body_archive_key" IS NOT NULL);
