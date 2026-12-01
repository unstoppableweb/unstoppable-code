export type CoreSessionBillingMapRow = {
  coreAccountExternalId: string;
  coreAgentSessionId: string;
  billingAccountExternalId: string;
  billingOwnerExternalId: string;
  billingOwnerEmail: string;
  chatExternalId: string;
};

type QueryClient = {
  query(text: string): Promise<{ rows: CoreSessionBillingMapRow[] }>;
};

export const CORE_SESSION_BILLING_MAP_QUERY = `
WITH session_ids AS (
  SELECT chat.id AS chat_id, chat.core_agent_session_id
  FROM cloud_chats chat
  WHERE chat.core_agent_session_id <> ''
  UNION
  SELECT history.chat_id, history.core_agent_session_id
  FROM cloud_chat_core_sessions history
)
SELECT account.core_context_account_id AS "coreAccountExternalId",
       session_ids.core_agent_session_id AS "coreAgentSessionId",
       account.external_id::text AS "billingAccountExternalId",
       owner.external_id::text AS "billingOwnerExternalId",
       owner.email AS "billingOwnerEmail",
       chat.external_id::text AS "chatExternalId"
FROM session_ids
JOIN cloud_chats chat ON chat.id = session_ids.chat_id
JOIN cloud_workspaces workspace ON workspace.id = chat.workspace_id
JOIN cloud_accounts account ON account.id = workspace.account_id
JOIN users owner ON owner.id = account.user_id
ORDER BY session_ids.core_agent_session_id, chat.external_id
`;

export async function exportCoreSessionBillingMap(
  db: QueryClient,
  write: (value: string) => unknown = (value) => process.stdout.write(value),
): Promise<number> {
  const { rows } = await db.query(CORE_SESSION_BILLING_MAP_QUERY);
  for (const row of rows) write(`${JSON.stringify(row)}\n`);
  return rows.length;
}
