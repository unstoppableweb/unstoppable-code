import {
  buildCoworkInjectedToolPrompt as buildSharedCoworkToolPrompt,
  buildWorktreeInjectedToolPrompt as buildSharedWorktreeToolPrompt,
  type PromptProvider,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/prompt';
import { isChatVisualsEnabled } from '../lib/chat-visuals-feature-flag';

export {
  buildAssignedLedgerEntriesPrompt,
  buildCodeGraphToolPromptLines,
  buildDeferredToolsGuidance,
  buildDelegateDeferredToolsGuidance,
  buildLedgerPlanModeInstruction,
  buildLedgerToolPrompt,
  buildManagedDelegationToolPrompt,
  ledgerToolNames,
  LEDGER_PROMPT_NUDGE,
  type AssignedLedgerEntry,
  type LedgerToolNames,
  type PromptProvider,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/prompt';

export function buildWorktreeInjectedToolPrompt(
  provider: PromptProvider,
  includeCodeGraphTools: boolean,
  includeSplitAgentTools: boolean,
  includeChatVisuals: boolean,
  includeDeferredTools = true,
): string {
  return buildSharedWorktreeToolPrompt(
    provider,
    includeCodeGraphTools,
    includeSplitAgentTools,
    includeChatVisuals && isChatVisualsEnabled(),
    includeDeferredTools,
  );
}

export function buildCoworkInjectedToolPrompt(
  provider: PromptProvider,
  includeChatVisuals: boolean,
  includeDeferredTools = false,
): string {
  return buildSharedCoworkToolPrompt(
    provider,
    includeChatVisuals && isChatVisualsEnabled(),
    includeDeferredTools,
  );
}
