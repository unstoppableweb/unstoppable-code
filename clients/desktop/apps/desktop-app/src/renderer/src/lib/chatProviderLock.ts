import { leftoverHarnessOf } from '@canopy/agent-transcript/lib/leftover-harness';
import type {
  AgentProviderType,
  ChatInterfaceMode,
  ChatModel,
  ModelHarness,
} from '@canopy/desktop-shared/types';
import {
  canSwitchProviderInPlace,
  getProviderForModel,
  inferLegacyExecutionHarness,
  isTerminalBackedInterfaceMode,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { isContinuableHarnessPair } from '@canopy/desktop-shared/lib/chat-continuation';
import { getProviderLabel } from '@/lib/providerLabels';
import type { ChatTab } from '@/stores/chat/types';

interface TabLike extends Pick<
  ChatTab,
  'provisionalFirstSend' | 'pendingUserMessages'
> {
  messages: { length: number };
  queuedMessages?: { length: number };
  sdkSessionId?: string;
  providerType?: AgentProviderType;
  executionHarness?: ModelHarness;
  executionHarnessExplicitlyChosen?: boolean;
  model?: ChatModel;
}

function hasConversationState(tab?: TabLike): boolean {
  if (!tab) return false;
  if (
    (tab.provisionalFirstSend?.phase === 'preparing' ||
      tab.provisionalFirstSend?.phase === 'failed') &&
    tab.messages.length === tab.pendingUserMessages?.length &&
    (tab.queuedMessages?.length ?? 0) === 0
  )
    return false;
  return tab.messages.length > 0 || (tab.queuedMessages?.length ?? 0) > 0;
}

export function getLockedProvider(
  tab?: TabLike,
): AgentProviderType | undefined {
  if (!hasConversationState(tab)) return undefined;
  return (
    tab?.providerType ??
    (tab?.model ? getProviderForModel(tab.model) : undefined)
  );
}

export function getLockedHarness(tab?: TabLike): ModelHarness | undefined {
  if (!hasConversationState(tab)) return undefined;
  if (tab?.executionHarness) return tab.executionHarness;
  return inferLegacyExecutionHarness({
    model: tab?.model,
    providerType: tab?.providerType,
    hasStarted: true,
  });
}

export function getLockedLeftoverHarness(
  tab?: TabLike,
): ModelHarness | undefined {
  return tab && hasConversationState(tab) ? leftoverHarnessOf(tab) : undefined;
}

export function getPickerLockedHarness(
  tab?: TabLike,
  picked: AgentProviderType = 'codex',
): ModelHarness | undefined {
  return picked === 'codex' && getLockedLeftoverHarness(tab)
    ? 'codex'
    : getLockedHarness(tab);
}

export function describeLockedProviderReason(
  lockedProvider: AgentProviderType,
  rowProvider: AgentProviderType,
): string {
  return `This chat is running on ${getProviderLabel(lockedProvider)}. Start a new chat to use ${getProviderLabel(rowProvider)} models.`;
}

export type ContinueBlockedCode =
  | 'not-continuable'
  | 'read-only'
  | 'busy'
  | 'queued'
  | 'pending-plan';

export type ContinueOnOtherHarnessCheck =
  | { ok: true }
  | { ok: false; code: ContinueBlockedCode; reason: string };

export interface ContinuableTabLike extends TabLike {
  kind?: string;
  status?: string;
  readOnly?: boolean;
  interfaceMode?: ChatInterfaceMode;
  pendingPlanExit?: unknown;
  hasUnansweredQuestion?: boolean;
  role?: 'primary';
}

export interface BotPrimaryHandoffScope {
  worktreeId: string | undefined;
  botsEnabled: boolean;
}

function isBotPrimaryHandoffSource(
  tab: ContinuableTabLike,
  projectId: string | undefined,
  scope: BotPrimaryHandoffScope | undefined,
): boolean {
  return (
    scope?.botsEnabled === true &&
    scope.worktreeId === BOT_PRIMARY_SCOPE_ID &&
    tab.role === 'primary' &&
    projectId !== undefined &&
    projectId !== APP_ADVISOR_PROJECT_ID &&
    isBotProjectId(projectId)
  );
}

function isOrchestratorContinueSource(
  tab: ContinuableTabLike,
  projectId: string | undefined,
): boolean {
  return projectId === APP_ADVISOR_PROJECT_ID && tab.role !== 'primary';
}

export function canContinueOnOtherHarness(
  tab: ContinuableTabLike | undefined,
  targetProvider: AgentProviderType,
  projectId: string | undefined,
  botPrimaryScope?: BotPrimaryHandoffScope,
): ContinueOnOtherHarnessCheck {
  return checkProviderChange(
    tab,
    targetProvider,
    projectId,
    isContinuableHarnessPair,
    (botTab) =>
      isBotPrimaryHandoffSource(botTab, projectId, botPrimaryScope) ||
      isOrchestratorContinueSource(botTab, projectId),
  );
}

export function canSwitchChatProvider(
  tab: ContinuableTabLike | undefined,
  targetProvider: AgentProviderType,
  projectId: string | undefined,
): ContinueOnOtherHarnessCheck {
  return checkProviderChange(
    tab,
    targetProvider,
    projectId,
    canSwitchProviderInPlace,
    () => false,
  );
}

function checkProviderChange(
  tab: ContinuableTabLike | undefined,
  targetProvider: AgentProviderType,
  projectId: string | undefined,
  pairAllowed: (
    lockedProvider: AgentProviderType,
    rowProvider: AgentProviderType,
  ) => boolean,
  botChatMayChange: (tab: ContinuableTabLike) => boolean,
): ContinueOnOtherHarnessCheck {
  if (!tab || tab.kind === 'file') {
    return {
      ok: false,
      code: 'not-continuable',
      reason: 'This chat cannot be continued.',
    };
  }

  const sourceProvider = getLockedProvider(tab);
  if (!sourceProvider) {
    return {
      ok: false,
      code: 'not-continuable',
      reason: 'This chat has nothing to continue yet.',
    };
  }
  if (
    !pairAllowed(sourceProvider, targetProvider) ||
    (projectId !== undefined &&
      isBotProjectId(projectId) &&
      !botChatMayChange(tab)) ||
    isTerminalBackedInterfaceMode(tab.interfaceMode)
  ) {
    return {
      ok: false,
      code: 'not-continuable',
      reason: describeLockedProviderReason(sourceProvider, targetProvider),
    };
  }

  if (tab.readOnly === true) {
    return {
      ok: false,
      code: 'read-only',
      reason: 'This chat is read only, so it cannot be continued.',
    };
  }

  if (tab.status === 'streaming') {
    return {
      ok: false,
      code: 'busy',
      reason:
        'This chat is still working. Stop or finish the current turn, then switch.',
    };
  }
  if ((tab.queuedMessages?.length ?? 0) > 0) {
    return {
      ok: false,
      code: 'queued',
      reason:
        'This chat still has queued messages. Let them finish or clear them, then switch.',
    };
  }

  if (tab.hasUnansweredQuestion === true) {
    return {
      ok: false,
      code: 'busy',
      reason:
        'This chat is waiting on your answer. Respond to the question, then switch.',
    };
  }

  if (tab.pendingPlanExit) {
    return {
      ok: false,
      code: 'pending-plan',
      reason:
        'Approve or reject the pending plan before continuing on another provider.',
    };
  }

  return { ok: true };
}
