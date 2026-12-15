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

/**
 * A message an agent, automation or watcher on this computer sent, or one
 * carrying its hidden context: another computer may only dismiss or cancel
 * it, never change or resend it (CAN-8710).
 */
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

/**
 * The return to the queue a generated row still owes after its ordinary
 * fallback, or undefined once anything superseded it: a newer attempt, an
 * edit (including an unsaved draft left by closing the editor), a pickup,
 * another state, or a new epoch (Stop, Interrupt, a copy).
 */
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

// Order is part of the persisted key format.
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

/** Explicit settings that can change which session consumes a message. */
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

/** Compare the persisted settings key exactly, except for approval authority. */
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

/** UI projections never expose provider payloads or session identities. */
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
        // A malformed stored token is no session; it never hides the row.
        ...(isDeliveryEditToken(row.editToken)
          ? { editToken: row.editToken }
          : {}),
      };
    });
}

/**
 * Whether `request` may steer into a session that applied
 * `sessionApprovalMode` and `sessionApprovalRules`: its other settings match
 * the chat's exactly, and the session holds no more approval authority than
 * the request's own turn would start with (`turn`, computed as at turn start).
 * A request narrower than the session therefore gets its own turn, and a
 * wider one gains nothing by steering (see `sessionApprovalWithinTurn`).
 */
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

/** A request's per-message settings other than approval, as one string. */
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
    // The exact requested speed, not its `fastMode` projection: Ultra fast
    // and Regular both project `false` but run different service tiers.
    readCodexSpeedRecord(request.modelConfig, request.codexFastModeEnabled) ??
      DEFAULT_CODEX_SPEED,
    request.pluginSelections,
    request.deferredToolsAllowed ?? true,
    // Native Codex tabs omit this renderer-only preference even when their
    // canonical record explicitly says 'canopy'. Both mean the native UI.
    request.interfaceMode ?? 'canopy',
    request.selectedRepoId,
    request.globalInstructionsSnapshot ?? '',
    request.subscriptionBillingOverride ?? false,
    request.aiCreditsRouting,
    request.codexProposalMode ?? 'optional',
  ];
  return JSON.stringify(requestSignature);
}

/** The per-message settings other than approval match the chat's exactly. */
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

/** Detach destination identities and runtime grants while keeping source evidence. */
export function detachInputDelivery(
  tab: PersistedChatTab,
  target: { projectId: string; worktreeId: string; chatId: string },
  createId: () => string,
): PersistedChatTab['inputDelivery'] {
  if (!isInputLedger(tab.inputDelivery)) return tab.inputDelivery;
  // The source chat owns its watchers, delegates, questions and automations.
  // Their undelivered input would otherwise surface in the copy as a message
  // its user sent (the copy strips the markers that identify it).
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
      // What the source chat admitted an agent send against.
      delete payload.admittedApproval;
      delete payload.pluginSelections;
      // A pipeline's per-turn settings, approvals and plugins included.
      delete payload.turnOverride;
      delete payload.quickTurn;
      delete payload.nativeAutomationRunInputId;
      delete payload.pendingSystemInstructions;
      // Plan ids are scoped to the source worktree.
      delete payload.activePlan;
      delete payload.aiCreditsRouting;
      delete payload.appAdvisorContext;
      delete payload.hiddenContext;
      // Only unconsumed inputs become new user resubmissions. Picked-up rows
      // and the tab's historical transcript retain their captured attribution.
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
