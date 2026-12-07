import { getModelCatalogProviderLabel } from '@canopy/protocol';
import type { AgentProviderType } from '../types';
import { sanitizeSystemInstructionText } from './pending-system-instructions';

/**
 * Execution harnesses a chat can be continued between. Ollama is deliberately
 * excluded in both directions: small local models follow a handoff summary
 * poorly, so a "continued" Ollama chat would silently lose the conversation.
 */
const CONTINUABLE_HARNESSES: readonly AgentProviderType[] = ['claude', 'codex'];

/**
 * True when the two providers are different execution harnesses that a chat can
 * be carried between. Used by the model picker to decide whether a
 * locked-provider row renders as a normal selectable model.
 */
export function isContinuableHarnessPair(
  lockedProvider: AgentProviderType | undefined,
  rowProvider: AgentProviderType | undefined,
): boolean {
  return (
    lockedProvider !== undefined &&
    rowProvider !== undefined &&
    lockedProvider !== rowProvider &&
    CONTINUABLE_HARNESSES.includes(lockedProvider) &&
    CONTINUABLE_HARNESSES.includes(rowProvider)
  );
}

/** Why a continuation found no current summary of its chat (CAN-9101). */
export const CONTINUATION_SUMMARY_STALE_MESSAGE =
  'This chat changed or its summary expired. Try continuing it again.';

/** A continued chat's handoff instruction, sanitized so it can't be dropped. */
export function continuationHandoffText(
  sourceProvider: AgentProviderType,
  summary: string,
): string {
  return sanitizeSystemInstructionText(`[SESSION HANDOFF]

This chat was continued from a ${getModelCatalogProviderLabel(sourceProvider)} session that cannot be resumed here. Below is a summary of that conversation. Use this context to continue seamlessly.

---
${summary}
---`);
}
