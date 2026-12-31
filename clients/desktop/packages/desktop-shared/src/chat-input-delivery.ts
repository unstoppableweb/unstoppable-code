import {
  isDeliveryEditToken,
  parseChatAgentSentInfo,
  parseChatWatcherFiredInfo,
} from '@canopy/protocol/remote-control/shell';
import type {
  ChatInputDeliveryView,
  ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell';
import {
  getExecutionHarnessForModel,
  resolveModelAlias,
  type ApprovalMode,
  type ApprovalRule,
  type ChatSendMessageRequest,
  type PersistedChatTab,
} from './types';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  sessionApprovalWithinTurn,
  type TurnApproval,
} from './lib/send-approval-narrowing';
import { isInternalChatRequest } from './lib/internal-chat-row';
import { isGeneratedInputRequest } from './lib/input-request-kind';
import {
  isInputLedger,
  type InputLedger,
} from '@canopy/agent-transcript/chat-state/chat-input-delivery';
export { isInputLedger, type InputLedger };

export function isHostOnlyInputRequest(
  request: Pick<
    ChatSendMessageRequest,
    | 'agentSenderProvenance'
    | 'nativeAutomationRunInputId'
    | 'watcherFired'
    | 'hiddenContext'
  >,
): boolean {
  return (
    request.agentSenderProvenance !== undefined ||
    request.nativeAutomationRunInputId !== undefined ||
    request.watcherFired !== undefined ||
    request.hiddenContext !== undefined
  );
}

export function validOrdinaryContinuation(
  ledger: InputLedger,
  row: InputLedger['rows'][number],
): { attemptId: string; epoch: number } | undefined {
  const continuation = row.ordinaryContinuation;
  if (
    !continuation ||
    row.state !== 'cancelled' ||
    row.draft !== undefined ||
    ledger.epoch !== continuation.epoch ||
    row.currentAttemptId !== continuation.attemptId ||
    row.attempts.some((attempt) => attempt.pickedUpAt !== undefined)
  )
    return undefined;
  const attempt = row.attempts.find(
    (candidate) => candidate.id === continuation.attemptId,
  );
  const attemptText = attempt?.displayText ?? attempt?.submittedText;
  return attemptText !== undefined && attemptText === row.text
    ? continuation
    : undefined;
}

const INPUT_SETTINGS_FIELDS = [
  'model',
  'providerType',
  'planMode',
  'approvalMode',
  'sessionApprovalRules',
  'thinkingLevel',
  'modelConfig',
  'pluginSelections',
  'deferredToolsAllowed',
  'interfaceMode',
  'subscriptionBillingOverride',
  'aiCreditsRouted',
  'aiCreditsRouting',
  'executionHarness',
  'selectedRepoId',
  'globalInstructionsSnapshot',
  'disabledGlobalPluginSelections',
  'codexFastModeEnabled',
  'proposalMode',
] as const satisfies readonly (keyof PersistedChatTab)[];

export function inputSettingsKey(tab: PersistedChatTab): string {
  return JSON.stringify(
    INPUT_SETTINGS_FIELDS.map((field) => {
      if (field === 'model')
        return tab.model ? resolveModelAlias(tab.model) : tab.model;
      if (field === 'sessionApprovalRules')
        return tab.sessionApprovalRules ?? [];
      return tab[field];
    }),
  );
}

export function inputSettingsKeyMatchesNonApproval(
  tab: PersistedChatTab,
  settingsKey: string,
): boolean {
  let stored: unknown;
  try {
    stored = JSON.parse(settingsKey);
  } catch {
    return false;
  }
  if (!Array.isArray(stored)) return false;
  const storedSettings: unknown[] = stored;
  INPUT_SETTINGS_FIELDS.forEach((field, index) => {
    if (field === 'approvalMode')
      storedSettings[index] = tab.approvalMode ?? null;
    if (field === 'sessionApprovalRules')
      storedSettings[index] = tab.sessionApprovalRules ?? [];
  });
  return JSON.stringify(storedSettings) === inputSettingsKey(tab);
}

export function inputDeliveryViews(
  value: unknown,
  capabilities?: ChatSteeringCapabilities,
): ChatInputDeliveryView[] {
  if (!isInputLedger(value)) return [];
  return value.rows
    .filter(
      (row) =>
        row.dismissedAt === undefined &&
        !isInternalChatRequest(row.payload) &&
        !row.attempts.some(
          (attempt) =>
            attempt.payloadSnapshot !== undefined &&
            isInternalChatRequest(attempt.payloadSnapshot),
        ),
    )
    .map((row) => {
      const agentSent = parseChatAgentSentInfo(row.payload.agentSent);
      return {
        id: row.id,
        revision: row.revision,
        state: row.state,
        text: row.text,
        draft: row.draft,
        editResubmits: row.editResubmits,
        reason: row.reason,
        watcherFired: parseChatWatcherFiredInfo(row.payload.watcherFired),
        ...(agentSent !== undefined ? { agentSent } : {}),
        attachmentCount: row.payload.attachmentPaths?.length ?? 0,
        canWithdraw:
          capabilities?.withdraw === true &&
          capabilities.generation ===
            row.attempts.find((a) => a.id === row.currentAttemptId)?.generation,
        ...(row.state === 'cancelled' &&
        row.notDelivered !== undefined &&
        row.notDelivered.attemptId === row.currentAttemptId
          ? { notDelivered: true }
          : {}),
        ...(isGeneratedInputRequest(row.payload) ? { generated: true } : {}),
        ...(row.hostOnly === true ? { hostOnly: true } : {}),
        ...(isDeliveryEditToken(row.editToken)
          ? { editToken: row.editToken }
          : {}),
      };
    });
}

export function inputRequestMatchesSettings(
  request: ChatSendMessageRequest,
  tab: PersistedChatTab,
  turn: TurnApproval,
  sessionApprovalMode: ApprovalMode | undefined,
  sessionApprovalRules: readonly ApprovalRule[] | undefined,
): boolean {
  return (
    inputRequestMatchesNonApprovalSettings(request, tab) &&
    sessionApprovalWithinTurn(
      sessionApprovalMode,
      sessionApprovalRules,
      turn,
      tab.sessionApprovalRules ?? [],
    )
  );
}

export function inputRequestNonApprovalSignature(
  request: ChatSendMessageRequest,
): string {
  const requestExecutionHarness =
    request.executionHarness ??
    (request.model ? getExecutionHarnessForModel(request.model) : undefined) ??
    (request.providerType === 'codex' ? 'codex' : 'claude');
  const requestSignature = [
    request.model ? resolveModelAlias(request.model) : undefined,
    request.providerType,
    requestExecutionHarness,
    request.planMode ?? false,
    request.modelConfig?.thinkingLevel ?? request.thinkingLevel ?? 'high',
    readCodexSpeedRecord(request.modelConfig, request.codexFastModeEnabled) ??
      DEFAULT_CODEX_SPEED,
    request.pluginSelections,
    request.deferredToolsAllowed ?? true,
    request.interfaceMode ?? 'canopy',
    request.selectedRepoId,
    request.globalInstructionsSnapshot ?? '',
    request.subscriptionBillingOverride ?? false,
    request.aiCreditsRouting,
    request.codexProposalMode ?? 'optional',
  ];
  return JSON.stringify(requestSignature);
}

export function inputRequestMatchesNonApprovalSettings(
  request: ChatSendMessageRequest,
  tab: PersistedChatTab,
): boolean {
  const tabSignature = [
    tab.model ? resolveModelAlias(tab.model) : undefined,
    tab.providerType,
    tab.executionHarness ??
      (tab.model ? getExecutionHarnessForModel(tab.model) : undefined) ??
      (tab.providerType === 'codex' ? 'codex' : 'claude'),
    tab.planMode ?? false,
    tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel ?? 'high',
    readCodexSpeedRecord(tab.modelConfig, tab.codexFastModeEnabled) ??
      DEFAULT_CODEX_SPEED,
    tab.pluginSelections,
    tab.deferredToolsAllowed ?? true,
    tab.interfaceMode ?? 'canopy',
    tab.selectedRepoId,
    tab.globalInstructionsSnapshot ?? '',
    tab.subscriptionBillingOverride ?? false,
    tab.aiCreditsRouting,
    tab.proposalMode ?? 'optional',
  ];
  return (
    inputRequestNonApprovalSignature(request) === JSON.stringify(tabSignature)
  );
}

export function detachInputDelivery(
  tab: PersistedChatTab,
  target: { projectId: string; worktreeId: string; chatId: string },
  createId: () => string,
): PersistedChatTab['inputDelivery'] {
  if (!isInputLedger(tab.inputDelivery)) return tab.inputDelivery;
  const rows = tab.inputDelivery.rows.filter(
    (row) => row.state === 'picked-up' || !isGeneratedInputRequest(row.payload),
  );
  return {
    ...tab.inputDelivery,
    epoch: tab.inputDelivery.epoch + 1,
    rows: rows.map((row) => {
      const id = createId();
      const payload: ChatSendMessageRequest = {
        ...row.payload,
        ...target,
        userMessageId: id,
      };
      delete payload.clientUserMessageId;
      delete payload.sdkSessionId;
      delete payload.claudeForkSession;
      delete payload.codexReconstructionSeedId;
      delete payload.sessionApprovalRules;
      delete payload.approvalMode;
      delete payload.admittedApproval;
      delete payload.pluginSelections;
      delete payload.turnOverride;
      delete payload.quickTurn;
      delete payload.nativeAutomationRunInputId;
      delete payload.pendingSystemInstructions;
      delete payload.activePlan;
      delete payload.aiCreditsRouting;
      delete payload.appAdvisorContext;
      delete payload.hiddenContext;
      if (row.state !== 'picked-up') {
        delete payload.agentSent;
        delete payload.agentSenderProvenance;
      }
      delete payload.asyncQuestionId;
      delete payload.watcherFired;
      delete payload.consolidatedWatcherUserMessageIds;
      delete payload.watcherPartSnapshots;
      delete payload.deferredToolsReloadEnabledResources;
      delete payload.startsNewTrackedChat;
      const state = ['pending', 'sending', 'cancelling', 'uncertain'].includes(
        row.state,
      )
        ? ('uncertain' as const)
        : row.state === 'picked-up'
          ? ('picked-up' as const)
          : ('cancelled' as const);
      const attempts = row.attempts.map((attempt) => {
        const detached = { ...attempt };
        delete detached.submittedText;
        delete detached.payloadSnapshot;
        return detached;
      });
      return {
        ...row,
        id,
        revision: 1,
        state,
        payload,
        attempts,
        currentAttemptId: undefined,
        editResubmits: false,
        queueIntent: undefined,
        ordinaryContinuation: undefined,
        ordinaryOnly: undefined,
        notDelivered: undefined,
        reason:
          state === 'uncertain'
            ? 'Copied message history. Delivery in the source chat was not confirmed.'
            : row.reason,
      };
    }),
  };
}
