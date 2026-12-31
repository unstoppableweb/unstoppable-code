import type {
  AgentProviderType,
  ChatInterfaceMode,
} from '@canopy/protocol/agent-providers';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { ModelHarness } from '@canopy/agent-transcript/chat-state/model-harnesses';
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

export type { ModelHarness };

/**
 * Shared pure `chat.set_model` reducer (CAN-9908): used by both Electron
 * main's `ChatStateService.setModel` and `core-daemon`'s chat lifecycle
 * module so confirmation, session parking, retained Codex speed, harness
 * locking/reset, terminal-mode cleanup, billing clear, persistent effort
 * clear, and notice/auto-route recording live in exactly one place.
 */

const ACTIVE_SESSION_FIELDS = [
  'sdkSessionId',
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

function userTurns(tab: PersistedChatTab): number | undefined {
  return tab.transcript?.userMessageCount;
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

export function hasChatPersistentEffort(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const thinkingLevel =
    'thinkingLevel' in value ? value.thinkingLevel : undefined;
  const modelConfig =
    'modelConfig' in value &&
    typeof value.modelConfig === 'object' &&
    value.modelConfig !== null
      ? value.modelConfig
      : undefined;
  const configThinkingLevel =
    modelConfig && 'thinkingLevel' in modelConfig
      ? modelConfig.thinkingLevel
      : undefined;
  const level = modelConfig
    ? (configThinkingLevel ?? thinkingLevel)
    : thinkingLevel;
  return level === 'persistent';
}

/**
 * Moves the tab's active session to a provider switch's outcome, on `next`.
 * Parks the outgoing provider's session under `providerSessions` and resumes
 * a returning provider's parked session when it has answered every user turn.
 */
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
  const awaitingAntigravityHandoff =
    from === 'antigravity' && tab.providerSwitchSeedPending === true;
  if (from !== undefined && tab.sdkSessionId && !awaitingAntigravityHandoff) {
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
  }
  if (Object.keys(parked).length > 0) next.providerSessions = parked;
  else delete next.providerSessions;
}

/**
 * A harness change on the same provider: clears active session fields and
 * marks the tab to seed the next turn once the chat has a user turn.
 */
export function resetSessionForHarnessChange(
  tab: PersistedChatTab,
  next: PersistedChatTab,
): void {
  for (const field of ACTIVE_SESSION_FIELDS) delete next[field];
  if (userTurns(tab) !== 0) next.providerSwitchSeedPending = true;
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

/** Portable rejection reason constants shared between main and daemon. */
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

/**
 * The guard half of `chat.set_model`: refuses a legacy client on persistent
 * effort, a provider the chat moved away from, an unconfirmed provider move
 * on a started chat, and a provider move during an active turn. Runs before
 * any durable change, also for a pick that clears the model. Returns the
 * chat's current provider.
 */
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

/**
 * Pure durable tab transition for `chat.set_model`.
 * Throws `ChatSetModelRejectedError` (or caller-provided error from
 * `onLegacyCodexEffort` / `verifyPersistent`) when a guard refuses the change.
 */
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
    currentHarness !== undefined &&
    targetHarness !== undefined &&
    currentHarness !== targetHarness;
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
    delete next.modelConfig;
    delete next.thinkingLevel;
    delete next.codexFastModeEnabled;
    delete next.interfaceMode;
    if (currentProvider === 'codex') {
      const retainedCodexSpeed = readCodexSpeedRecord(
        tab.modelConfig,
        tab.codexFastModeEnabled,
      );
      if (retainedCodexSpeed === undefined) {
        delete next.retainedCodexSpeed;
      } else {
        next.retainedCodexSpeed = retainedCodexSpeed;
      }
    } else if (command.providerType === 'codex') {
      if (isCodexSpeed(tab.retainedCodexSpeed)) {
        next.modelConfig = withCodexSpeed(undefined, tab.retainedCodexSpeed);
      }
      delete next.retainedCodexSpeed;
    }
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
  } else if (harnessChanged) {
    resetSessionForHarnessChange(tab, next);
  } else if (leavesTerminalMode) {
    delete next.sdkSessionId;
    delete next.globalInstructionsSnapshot;
    delete next.codexReconstructionSeedId;
    delete next.claudeForkSessionOnNextSend;
    delete next.claudeTerminal;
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
  if (hasChatPersistentEffort(next) && policy.verifyPersistent) {
    policy.verifyPersistent(next);
  }
  return next;
}
