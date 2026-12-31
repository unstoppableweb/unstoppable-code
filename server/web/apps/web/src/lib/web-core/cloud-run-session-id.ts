import { AI_CREDITS_PIPELINE_RUN_SESSION_PREFIX } from '@canopy/protocol';

const OPERATION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const CLOUD_RUN_LEDGER_RUN_KEY = 'cloudRunOperationId';

export function cloudRunAiCreditsSessionId(operationId: string): string {
  return `${AI_CREDITS_PIPELINE_RUN_SESSION_PREFIX}${operationId.toLowerCase()}`;
}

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
