ALTER TABLE "cowork_session_pending_debits"
  ADD COLUMN "funding_scope" VARCHAR(32),
  ADD COLUMN "funding_organization_id" INTEGER;

ALTER TABLE "cowork_session_pending_debits"
  ADD CONSTRAINT "cowork_session_pending_debits_funding_scope_check"
  CHECK ((
    ("funding_scope" IS NULL AND "funding_organization_id" IS NULL)
    OR ("funding_scope" = 'WALLET_ONLY' AND "funding_organization_id" IS NULL)
    OR ("funding_scope" = 'ORGANIZATION_POOL' AND "funding_organization_id" IS NOT NULL)
  ) IS TRUE);

CREATE INDEX "cloud_chat_core_sessions_core_agent_session_id_idx"
  ON "cloud_chat_core_sessions"("core_agent_session_id");
