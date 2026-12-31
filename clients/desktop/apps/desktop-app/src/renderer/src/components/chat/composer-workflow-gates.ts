import {
  deriveChatWorkflowCapabilities,
  type CanopyCapabilities,
  type ChatWorkflowTarget,
} from '@canopy/app-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkChatTarget } from '@/lib/cowork';

export interface ComposerWorkflowGates {
  readonly scheduledSends: boolean;
  readonly planModeReadOnly: boolean;
}

function composerWorkflowTarget(
  projectId: string | undefined,
): ChatWorkflowTarget | undefined {
  if (projectId === undefined) return undefined;
  if (isBotProjectId(projectId)) return 'app-advisor-entry';
  return isCoworkChatTarget(projectId) ? 'cowork' : 'worktree';
}

export function resolveComposerWorkflowGates(input: {
  readonly providerType: string | undefined;
  readonly interfaceMode: string;
  readonly projectId: string | undefined;
  readonly capabilities: CanopyCapabilities;
}): ComposerWorkflowGates {
  const { providerType, interfaceMode } = input;
  const accountHarness =
    providerType === 'cursor' ||
    providerType === 'copilot' ||
    providerType === 'opencode';
  if (!accountHarness) {
    return {
      scheduledSends:
        interfaceMode !== 'claude-code' &&
        input.capabilities.automations === true,
      planModeReadOnly: false,
    };
  }
  const workflows = deriveChatWorkflowCapabilities({
    resolvedProvider: providerType,
    interfaceMode,
    target: composerWorkflowTarget(input.projectId),
    capabilities: input.capabilities,
  });
  return {
    scheduledSends: workflows.scheduledMessages,
    planModeReadOnly: !(workflows.planMode && workflows.planReview),
  };
}
