import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import { readCodexSpeedRecord } from '@canopy/protocol/codex-speed';

export interface RemoteSettingsModelFacts {
  providerForModel(model: string): string | undefined;
  legacyHarness(input: {
    readonly model?: string;
    readonly providerType?: PersistedChatTab['providerType'];
    readonly hasStarted: boolean;
  }): string | undefined;
  autoSpeedRefusal(
    speed: NonNullable<ReturnType<typeof readCodexSpeedRecord>>,
  ): string | null;
}

const AUTO_KEEPS_HARNESS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'opencode',
]);

export const REMOTE_AUTO_PROVIDER_REFUSAL =
  'Auto would move this chat to another provider. Turn on Auto on that computer, or start a new chat.';
export const REMOTE_SPEED_PROVIDER_REFUSAL =
  'Speed applies only to Codex chats. Change the model on that computer first.';
export const REMOTE_PLAN_APPROVAL_REFUSAL =
  'Approve this plan on the computer running the chat.';
export const REMOTE_TERMINAL_MODES_REFUSAL =
  'This chat runs in a terminal on the other computer. Change it there.';

export function chatTabConversationStarted(tab: PersistedChatTab): boolean {
  return (
    (tab.transcript?.messageCount ??
      tab.transcript?.committedMessageCount ??
      tab.messages.length) > 0
  );
}

export function autoMovesStartedChat(
  tab: PersistedChatTab,
  facts: RemoteSettingsModelFacts,
): boolean {
  const harness =
    tab.executionHarness ??
    facts.legacyHarness({
      model: tab.model,
      providerType: tab.providerType,
      hasStarted: true,
    });
  const provider =
    tab.providerType ??
    (tab.model ? facts.providerForModel(tab.model) : undefined);
  return !(
    harness !== undefined &&
    AUTO_KEEPS_HARNESS.has(harness) &&
    (provider === undefined || AUTO_KEEPS_HARNESS.has(provider))
  );
}

export function autoTurnOnRefusal(
  tab: PersistedChatTab,
  facts: RemoteSettingsModelFacts,
): string | null {
  return chatTabConversationStarted(tab) && autoMovesStartedChat(tab, facts)
    ? REMOTE_AUTO_PROVIDER_REFUSAL
    : null;
}

export function planApprovalRefusal(
  tab: Pick<PersistedChatTab, 'pendingPlanExit'>,
  patch: { readonly trackedPlanReviewStatus?: unknown },
): string | null {
  if (patch.trackedPlanReviewStatus !== 'approved') return null;
  const source = tab.pendingPlanExit?.source;
  return source === 'opencode' || source === 'cursor'
    ? REMOTE_PLAN_APPROVAL_REFUSAL
    : null;
}

export function modesRefusal(
  tab: PersistedChatTab,
  patch: {
    readonly modelConfig?: { readonly thinkingLevel?: unknown } | null;
    readonly thinkingLevel?: string | null;
  },
  terminalRuns: boolean,
  facts: RemoteSettingsModelFacts,
): string | null {
  const config = patch.modelConfig ?? undefined;
  const speed = readCodexSpeedRecord(config);
  const level = config?.thinkingLevel ?? patch.thinkingLevel ?? undefined;
  const changesSpeed =
    speed !== undefined &&
    speed !== readCodexSpeedRecord(tab.modelConfig, tab.codexFastModeEnabled);
  const changesThinking =
    level !== undefined &&
    level !== (tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel);
  if (terminalRuns && (changesSpeed || changesThinking))
    return REMOTE_TERMINAL_MODES_REFUSAL;
  const provider =
    tab.providerType ??
    (tab.model ? facts.providerForModel(tab.model) : undefined);
  if (changesSpeed && provider !== 'codex')
    return REMOTE_SPEED_PROVIDER_REFUSAL;
  return changesSpeed && tab.modelSelectionMode === 'auto'
    ? facts.autoSpeedRefusal(speed)
    : null;
}
