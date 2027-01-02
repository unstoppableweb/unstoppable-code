import { getModelCatalogProviderLabel } from '@canopy/protocol';
import type { AgentProviderType } from '../types';
import { sanitizeSystemInstructionText } from './pending-system-instructions';

const CONTINUABLE_HARNESSES: readonly AgentProviderType[] = ['claude', 'codex'];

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

export const CONTINUATION_SUMMARY_STALE_MESSAGE =
  'This chat changed or its summary expired. Try continuing it again.';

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
