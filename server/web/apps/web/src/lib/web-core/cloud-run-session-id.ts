// ---------------------------------------------------------------------------
// A cloud run's AI Credits session id (CAN-6375, plan CP-68):
// `pipeline-run:<operationId>`. The web core mints the run's session under it
// (`cloud-run-model-routes.ts`), and the LLM proxy reads it back to bill the
// session to the run's owner and to attribute its routes.
// ---------------------------------------------------------------------------

import { AI_CREDITS_PIPELINE_RUN_SESSION_PREFIX } from '@canopy/protocol';

const OPERATION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The ledger metadata key a cloud run's sandbox debit names its run by
 * (CAN-6881): `sandbox-settlement.ts` writes it, and the run's cost and caps
 * read it through the `ai_credit_ledger_entries_cloud_run_idx` expression
 * index.
 */
export const CLOUD_RUN_LEDGER_RUN_KEY = 'cloudRunOperationId';

/** The AI Credits session id of a cloud run. */
export function cloudRunAiCreditsSessionId(operationId: string): string {
  return `${AI_CREDITS_PIPELINE_RUN_SESSION_PREFIX}${operationId.toLowerCase()}`;
}

/** The run a cloud run's AI Credits session id names, or null. */
export function cloudRunOfAiCreditsSession(
  sessionId: string | null | undefined,
): string | null {
  if (!sessionId?.startsWith(AI_CREDITS_PIPELINE_RUN_SESSION_PREFIX))
    return null;
  const operationId = sessionId.slice(
    AI_CREDITS_PIPELINE_RUN_SESSION_PREFIX.length,
  );
  return OPERATION_ID.test(operationId) ? operationId : null;
}
