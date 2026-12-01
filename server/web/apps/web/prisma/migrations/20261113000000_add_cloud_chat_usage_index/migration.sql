-- CAN-6180: the web core reads a cloud task's cost from the USAGE rows its
-- chats' Core sessions were billed by: `syncChatUsage` debits for messages
-- Core priced, and LLM proxy debits for Cowork harness turns, both keyed by
-- `metadata.coreAgentSessionId`. Partial on those two reasons, and keyed on
-- the session alone: an organization-funded debit has no user_id, and the
-- read is authorized by the task, not by the row's owner. Prisma cannot
-- express an index on a JSON expression, so it lives here; schema.prisma
-- lists it as known drift.
CREATE INDEX IF NOT EXISTS "ai_credit_ledger_entries_cloud_chat_session_idx"
  ON "ai_credit_ledger_entries" ((metadata->>'coreAgentSessionId'))
  WHERE "reason" IN ('cloud_chat_usage', 'llm_proxy_usage');
