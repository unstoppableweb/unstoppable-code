import type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/protocol/agent-providers';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { ModelHarness } from '@canopy/agent-transcript/chat-state/model-harnesses';
import {
  clearHarness,
  leftoverHarnessOf,
} from '@canopy/agent-transcript/lib/leftover-harness';
import type {
  ParkedProviderSession,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import {
  canonicalizeAgentModelConfig,
  isCodexSpeed,
  readCodexSpeedRecord,
  withCodexSpeed,
} from '@canopy/protocol/codex-speed';
import { chatTabConversationStarted } from '../../host/remote/settings-rules';
import { hasChatPersistentEffort } from './chat-persistent-effort';

export type { ModelHarness };
export { hasChatPersistentEffort };
export * from './chat-continuation-projection';

const ACTIVE_SESSION_FIELDS = [
  'sdkSessionId',
  'guessedSdkSessionId',
  'globalInstructionsSnapshot',
  'codexReconstructionSeedId',
  'claudeForkSessionOnNextSend',
  'claudeTerminal',
] as const;

const IN_PLACE_SWITCH_PROVIDERS: ReadonlySet<AgentProviderType> = new Set([
  'claude',
  'codex',
  'cursor',
  'copilot',
  'antigravity',
]);

const NAMES_SESSION_BEFORE_HISTORY: ReadonlySet<AgentProviderType> = new Set([
  'antigravity',
  'claude',
  'codex',
  'cursor',
  'opencode',
]);

function userTurns(tab: PersistedChatTab): number | undefined {
  const { transcript } = tab;
  if (!transcript || transcript.userMessageCount !== undefined)
    return transcript?.userMessageCount;
  const loadedRows = Object.prototype.hasOwnProperty.call(tab, 'messages')
    ? tab.messages.length
    : 0;
  return transcript.committedMessageCount === 0 &&
    !transcript.hasActiveSidecar &&
    loadedRows === 0
    ? 0
    : undefined;
}

export function switchingBackSettlesHistory(tab: PersistedChatTab): boolean {
  const turns = userTurns(tab);
  if (turns === undefined) return false;
  return (
    turns === 0 ||
    Object.values(tab.providerSessions ?? {}).some(
      (parked) => parked.userMessageCount === turns,
    )
  );
}

export function canSwitchChatProviderInPlace(
  from: AgentProviderType | undefined,
  to: AgentProviderType | undefined,
): boolean {
  return (
    from !== undefined &&
    to !== undefined &&
    from !== to &&
    IN_PLACE_SWITCH_PROVIDERS.has(from) &&
    IN_PLACE_SWITCH_PROVIDERS.has(to)
  );
}

export function isTerminalBackedChatInterfaceMode(
  mode: ChatInterfaceMode | undefined,
): mode is 'claude-code' | 'auto' {
  return mode === 'claude-code' || mode === 'auto';
}

export function applyProviderSwitchToSession(
  tab: PersistedChatTab,
  next: PersistedChatTab,
  from: AgentProviderType | undefined,
  to: AgentProviderType,
  options: { resume: boolean } = { resume: true },
): void {
  for (const field of ACTIVE_SESSION_FIELDS) delete next[field];
  const parked: Partial<Record<AgentProviderType, ParkedProviderSession>> = {
    ...tab.providerSessions,
  };
  const turns = userTurns(tab);
  const mayLackHistory =
    from !== undefined &&
    NAMES_SESSION_BEFORE_HISTORY.has(from) &&
    tab.providerSwitchSeedPending === true;
  if (from !== undefined && tab.sdkSessionId && !mayLackHistory) {
    parked[from] = {
      sdkSessionId: tab.sdkSessionId,
      ...(tab.globalInstructionsSnapshot !== undefined
        ? { globalInstructionsSnapshot: tab.globalInstructionsSnapshot }
        : {}),
      ...(from === 'codex' && tab.codexReconstructionSeedId !== undefined
        ? { codexReconstructionSeedId: tab.codexReconstructionSeedId }
        : {}),
      ...(tab.claudeForkSessionOnNextSend === true
        ? { claudeForkSessionOnNextSend: true }
        : {}),
      ...(turns !== undefined ? { userMessageCount: turns } : {}),
    };
  }
  const returning = parked[to];
  if (
    options.resume &&
    returning !== undefined &&
    turns !== undefined &&
    returning.userMessageCount === turns
  ) {
    next.sdkSessionId = returning.sdkSessionId;
    if (returning.globalInstructionsSnapshot !== undefined)
      next.globalInstructionsSnapshot = returning.globalInstructionsSnapshot;
    if (returning.codexReconstructionSeedId !== undefined)
      next.codexReconstructionSeedId = returning.codexReconstructionSeedId;
    if (returning.claudeForkSessionOnNextSend === true)
      next.claudeForkSessionOnNextSend = true;
    delete parked[to];
    delete next.providerSwitchSeedPending;
  } else if (turns === undefined || turns > 0) {
    next.providerSwitchSeedPending = true;
  } else {
    delete next.providerSwitchSeedPending;
  }
  if (Object.keys(parked).length > 0) next.providerSessions = parked;
  else delete next.providerSessions;
}

export function resetSessionForHarnessChange(
  tab: PersistedChatTab,
  next: PersistedChatTab,
): void {
  for (const field of ACTIVE_SESSION_FIELDS) delete next[field];
  if (userTurns(tab) !== 0) next.providerSwitchSeedPending = true;
  else delete next.providerSwitchSeedPending;
}

export interface ChatSetModelNoticeInput {
  readonly id: string;
  readonly timestamp: number;
  readonly text: string;
}

export interface ChatSetModelSettingsInput {
  readonly thinkingLevel: PersistedChatTab['thinkingLevel'];
  readonly modelConfig: AgentModelConfig;
  readonly codexFastModeEnabled: boolean;
  readonly interfaceMode: ChatInterfaceMode | null;
}

export interface ChatSetModelCommandInput {
  readonly model: string;
  readonly providerType: AgentProviderType;
  readonly executionHarness?: ModelHarness;
  readonly settings?: ChatSetModelSettingsInput;
  readonly notice?: ChatSetModelNoticeInput;
  readonly preserveModelSelectionMode?: true;
  readonly autoRoutedMessageId?: string;
}

export interface ChatSetModelGuardOptions {
  readonly expectedProviderType?: AgentProviderType;
  readonly requireProviderSwitchConfirmation?: true;
  readonly legacyCodexEffort?: boolean;
}

export interface ChatSetModelRuntimeSnapshot {
  readonly hasActiveTurn: boolean;
  readonly hasQueuedMessages: boolean;
  readonly status?: string;
}

export interface ChatSetModelPolicyContext {
  readonly getProviderForModel: (
    model: string,
  ) => AgentProviderType | undefined;
  readonly hasContinuationSession: (tab: PersistedChatTab) => boolean;
  readonly currentHarness: ModelHarness | undefined;
  readonly targetHarness: ModelHarness | undefined;
  readonly resolveSavedTargetHarness: () => ModelHarness | undefined;
  readonly supportsHarnessChoice: boolean;
  readonly isNativeOpenCodeCurrent: boolean;
  readonly isNativeOpenCodeNext: boolean;
  readonly onLegacyCodexEffort?: () => never;
  readonly verifyPersistent?: (next: PersistedChatTab) => void;
}

export const CHAT_SET_MODEL_REJECTION_REASONS = {
  movedProvider:
    'This chat moved to another provider meanwhile. Choose the model again.',
  needsConfirmation:
    'Moving this chat to another provider needs your confirmation.',
  waitForTurn:
    'Wait for the current turn to finish before switching providers.',
  unsupportedHarness: 'This model does not support the selected harness.',
  newChatForHarness: 'Start a new chat to change its harness.',
  openCodeProviderMismatch:
    'The selected provider does not match the OpenCode harness.',
  newChatForOpenCodeBilling:
    'Start a new chat to change the OpenCode billing selection.',
  invalidNotice: 'Invalid model change notice',
  legacyEffort:
    'This chat uses persistent effort and cannot be changed from an older Remote Control client.',
  persistentUnconfirmed:
    "Couldn't confirm Persistent for this model and account. Choose another effort level.",
} as const;

export const CHAT_REPOSITORY_REJECTION_REASONS = {
  unknown: 'This repository is not part of the workspace.',
  locked: 'The folder of a chat that has started cannot change.',
} as const;

export const CHAT_COMMAND_KEY_REUSED_REASON =
  'This idempotency key was used with other parameters.';

export const CHAT_CHANGE_NOT_SAVED_REASON = 'The chat change was not saved.';

export const CHAT_SCOPE_DELETING_REASON = 'Chat scope is being deleted';

export const isChatCreateToRepeat = ({
  outcome,
  reason,
}: {
  readonly outcome: string;
  readonly reason?: string;
}): boolean =>
  outcome === 'rejected' &&
  (reason === CHAT_CHANGE_NOT_SAVED_REASON ||
    reason === CHAT_SCOPE_DELETING_REASON);

export class ChatSetModelRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatSetModelRejectedError';
  }
}

const STARTED_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export function assertChatSetModelGuards(input: {
  readonly tab: PersistedChatTab;
  readonly command: Pick<ChatSetModelCommandInput, 'providerType' | 'settings'>;
  readonly guards?: ChatSetModelGuardOptions;
  readonly runtime?: ChatSetModelRuntimeSnapshot;
  readonly policy: Pick<
    ChatSetModelPolicyContext,
    'getProviderForModel' | 'hasContinuationSession' | 'onLegacyCodexEffort'
  >;
}): AgentProviderType | undefined {
  const { tab, command, guards = {}, runtime, policy } = input;
  if (
    guards.legacyCodexEffort &&
    (hasChatPersistentEffort(tab) || hasChatPersistentEffort(command.settings))
  ) {
    if (policy.onLegacyCodexEffort) policy.onLegacyCodexEffort();
    throw new ChatSetModelRejectedError(
      CHAT_SET_MODEL_REJECTION_REASONS.legacyEffort,
    );
  }
  const currentProvider =
    tab.providerType ??
    (tab.model ? policy.getProviderForModel(tab.model) : command.providerType);
  if (
    guards.expectedProviderType !== undefined &&
    currentProvider !== guards.expectedProviderType
  ) {
    throw new ChatSetModelRejectedError(
      CHAT_SET_MODEL_REJECTION_REASONS.movedProvider,
    );
  }
  if (
    guards.requireProviderSwitchConfirmation === true &&
    (policy.hasContinuationSession(tab) || tab.messages.length > 0) &&
    currentProvider !== command.providerType
  ) {
    throw new ChatSetModelRejectedError(
      CHAT_SET_MODEL_REJECTION_REASONS.needsConfirmation,
    );
  }
  if (
    runtime?.hasActiveTurn === true &&
    ((guards.expectedProviderType !== undefined &&
      currentProvider !== command.providerType) ||
      (canSwitchChatProviderInPlace(currentProvider, command.providerType) &&
        (currentProvider === 'antigravity' ||
          command.providerType === 'antigravity')))
  ) {
    throw new ChatSetModelRejectedError(
      CHAT_SET_MODEL_REJECTION_REASONS.waitForTurn,
    );
  }
  return currentProvider;
}

function moveSettingsToProvider(
  tab: PersistedChatTab,
  next: PersistedChatTab,
  from: AgentProviderType | undefined,
  to: AgentProviderType,
): void {
  delete next.modelConfig;
  delete next.thinkingLevel;
  delete next.codexFastModeEnabled;
  delete next.interfaceMode;
  if (from === 'codex') {
    const retainedCodexSpeed = readCodexSpeedRecord(
      tab.modelConfig,
      tab.codexFastModeEnabled,
    );
    if (retainedCodexSpeed === undefined) {
      delete next.retainedCodexSpeed;
    } else {
      next.retainedCodexSpeed = retainedCodexSpeed;
    }
  } else if (to === 'codex') {
    if (isCodexSpeed(tab.retainedCodexSpeed)) {
      next.modelConfig = withCodexSpeed(undefined, tab.retainedCodexSpeed);
    }
    delete next.retainedCodexSpeed;
  }
}

export function pickChatProviderWithoutModel(
  tab: PersistedChatTab,
  from: AgentProviderType | undefined,
  to: AgentProviderType,
): PersistedChatTab {
  const next: PersistedChatTab = {
    ...tab,
    providerType: to,
    modelExplicitlyChosen: true,
  };
  delete next.model;
  delete next.modelSelectionMode;
  if (from === to) return next;
  moveSettingsToProvider(tab, next, from, to);
  delete next.executionHarness;
  delete next.executionHarnessExplicitlyChosen;
  applyProviderSwitchToSession(tab, next, from, to);
  return next;
}

function refusesLeftoverHarnessChange(
  tab: PersistedChatTab,
  provider: AgentProviderType | undefined,
  targetHarness: ModelHarness | undefined,
): boolean {
  if (provider !== 'ollama') return false;
  const leftover = leftoverHarnessOf(tab);
  return (
    leftover !== undefined &&
    targetHarness !== leftover &&
    chatTabConversationStarted(tab)
  );
}

export function reduceChatSetModelTab(input: {
  readonly tab: PersistedChatTab;
  readonly command: ChatSetModelCommandInput;
  readonly guards?: ChatSetModelGuardOptions;
  readonly runtime?: ChatSetModelRuntimeSnapshot;
  readonly policy: ChatSetModelPolicyContext;
}): PersistedChatTab {
  const { tab, command, guards = {}, runtime, policy } = input;
  const currentProvider = assertChatSetModelGuards({
    tab,
    command,
    guards,
    ...(runtime !== undefined ? { runtime } : {}),
    policy,
  });
  const { currentHarness, targetHarness } = policy;
  if (refusesLeftoverHarnessChange(tab, command.providerType, targetHarness)) {
    throw new ChatSetModelRejectedError(
      CHAT_SET_MODEL_REJECTION_REASONS.newChatForHarness,
    );
  }
  const dropsLeftover =
    leftoverHarnessOf(tab) !== undefined &&
    command.providerType === 'codex' &&
    targetHarness === 'codex';
  if (dropsLeftover && runtime?.hasActiveTurn === true) {
    throw new ChatSetModelRejectedError(
      CHAT_SET_MODEL_REJECTION_REASONS.waitForTurn,
    );
  }
  const started =
    policy.hasContinuationSession(tab) ||
    tab.messages.length > 0 ||
    runtime?.hasQueuedMessages === true ||
    (runtime?.status !== undefined &&
      STARTED_RUNTIME_STATUSES.has(runtime.status));
  if (command.executionHarness !== undefined || targetHarness === 'opencode') {
    if (!targetHarness || !policy.supportsHarnessChoice) {
      throw new ChatSetModelRejectedError(
        CHAT_SET_MODEL_REJECTION_REASONS.unsupportedHarness,
      );
    }
    const autoStartingFirstTurn =
      command.preserveModelSelectionMode === true &&
      tab.sdkSessionId === undefined &&
      tab.messages.length === 1 &&
      runtime?.status === 'starting';
    if (
      !autoStartingFirstTurn &&
      !dropsLeftover &&
      started &&
      currentHarness !== targetHarness &&
      !canSwitchChatProviderInPlace(currentProvider, command.providerType)
    ) {
      throw new ChatSetModelRejectedError(
        CHAT_SET_MODEL_REJECTION_REASONS.newChatForHarness,
      );
    }
  }
  if (targetHarness === 'opencode' && command.providerType !== 'opencode') {
    throw new ChatSetModelRejectedError(
      CHAT_SET_MODEL_REJECTION_REASONS.openCodeProviderMismatch,
    );
  }
  if (
    currentHarness === 'opencode' &&
    started &&
    (targetHarness !== 'opencode' ||
      policy.isNativeOpenCodeCurrent !== policy.isNativeOpenCodeNext)
  ) {
    throw new ChatSetModelRejectedError(
      CHAT_SET_MODEL_REJECTION_REASONS.newChatForOpenCodeBilling,
    );
  }
  const harnessChanged =
    dropsLeftover ||
    (currentHarness !== undefined &&
      targetHarness !== undefined &&
      currentHarness !== targetHarness);
  const leavesTerminalMode =
    isTerminalBackedChatInterfaceMode(tab.interfaceMode) &&
    !isTerminalBackedChatInterfaceMode(
      command.settings
        ? (command.settings.interfaceMode ?? undefined)
        : tab.interfaceMode,
    );
  const next: PersistedChatTab = {
    ...tab,
    model: command.model,
    providerType: command.providerType,
    ...(command.notice ? {} : { modelExplicitlyChosen: true }),
    messages:
      command.notice &&
      !tab.messages.some((message) => message.id === command.notice?.id)
        ? [
            ...tab.messages,
            {
              id: command.notice.id,
              role: 'system',
              timestamp: command.notice.timestamp,
              blocks: [{ type: 'text', text: command.notice.text }],
            },
          ]
        : tab.messages,
    ...(command.autoRoutedMessageId !== undefined
      ? {
          autoRoutedModels: {
            ...tab.autoRoutedModels,
            [command.autoRoutedMessageId]: command.model,
          },
        }
      : {}),
  };
  if (command.preserveModelSelectionMode !== true) {
    delete next.modelSelectionMode;
  }
  if (currentProvider !== command.providerType) {
    moveSettingsToProvider(tab, next, currentProvider, command.providerType);
    if (command.executionHarness !== undefined && targetHarness) {
      next.executionHarness = policy.resolveSavedTargetHarness();
      next.executionHarnessExplicitlyChosen = true;
    } else {
      delete next.executionHarness;
    }
    applyProviderSwitchToSession(
      tab,
      next,
      currentProvider,
      command.providerType,
    );
  } else if (dropsLeftover) {
    clearHarness(next);
    if (command.executionHarness !== undefined) {
      next.executionHarness = policy.resolveSavedTargetHarness();
      next.executionHarnessExplicitlyChosen = true;
    }
    resetSessionForHarnessChange(tab, next);
  } else if (harnessChanged) {
    resetSessionForHarnessChange(tab, next);
  } else if (leavesTerminalMode) {
    const started = tab.messages.length > 0;
    const unsentFork = started && tab.claudeForkSessionOnNextSend === true;
    if (!unsentFork) {
      const terminalSession = started
        ? tab.claudeTerminal?.sdkSessionId
        : undefined;
      if (terminalSession === undefined) delete next.sdkSessionId;
      else next.sdkSessionId = terminalSession;
      delete next.globalInstructionsSnapshot;
      delete next.claudeForkSessionOnNextSend;
    }
    delete next.codexReconstructionSeedId;
    delete next.claudeTerminal;
  } else if (
    command.notice !== undefined &&
    tab.model !== command.model &&
    command.providerType !== 'claude'
  ) {
    delete next.sdkSessionId;
    delete next.globalInstructionsSnapshot;
    delete next.claudeForkSessionOnNextSend;
  }
  if (
    targetHarness === 'cursor' ||
    command.providerType === 'cursor' ||
    targetHarness === 'copilot' ||
    targetHarness === 'antigravity' ||
    command.providerType === 'copilot' ||
    command.providerType === 'antigravity' ||
    targetHarness === 'opencode' ||
    command.providerType === 'opencode'
  ) {
    delete next.aiCreditsRouting;
    delete next.subscriptionBillingOverride;
    delete next.billingExplicitlyChosen;
  }
  if (command.settings) {
    const settingsModelConfig = canonicalizeAgentModelConfig(
      command.settings.modelConfig,
    );
    next.thinkingLevel = command.settings.thinkingLevel;
    next.modelConfig = settingsModelConfig;
    next.codexFastModeEnabled =
      settingsModelConfig.fastMode ?? command.settings.codexFastModeEnabled;
    if (command.settings.interfaceMode) {
      next.interfaceMode = command.settings.interfaceMode;
    } else {
      delete next.interfaceMode;
    }
  }
  if (
    (tab.model !== command.model || harnessChanged) &&
    (next.modelConfig?.thinkingLevel ?? next.thinkingLevel) === 'persistent'
  ) {
    delete next.thinkingLevel;
    const modelConfig = { ...next.modelConfig };
    delete modelConfig.thinkingLevel;
    next.modelConfig = modelConfig;
  }
  if (targetHarness === 'opencode') {
    next.executionHarness = policy.resolveSavedTargetHarness();
    next.executionHarnessExplicitlyChosen = true;
  } else if (tab.messages.length === 0) {
    if (
      command.executionHarness !== undefined ||
      (tab.model === command.model &&
        tab.executionHarnessExplicitlyChosen === true)
    ) {
      next.executionHarness = policy.resolveSavedTargetHarness();
      next.executionHarnessExplicitlyChosen = true;
    } else {
      delete next.executionHarness;
      delete next.executionHarnessExplicitlyChosen;
    }
  }
  if (next.sdkSessionId !== tab.sdkSessionId) delete next.guessedSdkSessionId;
  if (hasChatPersistentEffort(next) && policy.verifyPersistent) {
    policy.verifyPersistent(next);
  }
  return next;
}
