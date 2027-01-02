import {
  buildCoworkInjectedToolPrompt as buildSharedCoworkToolPrompt,
  buildWorktreeInjectedToolPrompt as buildSharedWorktreeToolPrompt,
  type PromptProvider,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/prompt';
import { isChatVisualsEnabled } from '../lib/chat-visuals-feature-flag';

export {
  buildAssignedLedgerEntriesPrompt,
  buildDeferredToolsGuidance,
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
  includeSplitAgentTools: boolean,
  includeChatVisuals: boolean,
  includeDeferredTools = true,
): string {
  return buildSharedWorktreeToolPrompt(
    provider,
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
