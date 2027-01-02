import { turnStartChoices } from '@canopy/core-runtime/node/agent/tools-on-turns';
import {
  sendDenyRulesBeyond,
  type ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  chatTurnBillingChoice,
  CoreChatMessageSendHostSendSchema,
  CoreChatTurnLaunchIntentSchema,
  sameChatTurnBillingChoice,
  type CoreChatTurnBilling,
  type CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  isWorkflowAssistantScopeId,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { pluginSelectionsEqual } from './catalog-selection';
import { desktopSharedPluginSelectionsNormalizer } from './canopy-json-source';
import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import {
  needsMainsChecks,
  onlyAScheduleSent,
  onlyAWatcherSent,
} from './chat-queued-row-sender';

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
export type QueuedRequest = NonNullable<
  ChatState['runtimeByChatId'][string]['queuedMessages']
>[number]['request'];
type ChatTab = Exclude<
  ChatState['tabsFile']['tabs'][number],
  { readonly kind: 'file' }
>;

export const OLD_ROW_PAYER =
  "This message was saved with another choice of who pays than this chat has now. Check the chat's billing, then send it again.";
const OLD_ROW_RULES =
  "This message was saved with a rule that blocks something, and this chat no longer has it. Check the chat's approvals, then send it again.";
export const OLD_ROW_SETTINGS =
  "This message was saved by an older version with settings that can't be carried over. Check the chat, then send it again.";

const CARRIED_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'userMessageId',
  'clientUserMessageId',
  'text',
  'model',
  'modelSelectionMode',
  'quickTurn',
  'modelConfig',
  'thinkingLevel',
  'codexFastModeEnabled',
  'approvalMode',
  'inputMode',
  'planMode',
  'codexProposalMode',
  'deferredToolsAllowed',
  'providerType',
  'executionHarness',
  'selectedRepoId',
  'startFreshSession',
  'sdkSessionId',
  'globalInstructionsSnapshot',
  'codexReconstructionSeedId',
  'sendWhileRunning',
  'steerTurnId',
  'startsNewTrackedChat',
  'preserveActiveTab',
  'quickTurn',
]);
const CARRIED_FROM_CHAT: ReadonlySet<string> = new Set([
  'aiCreditsRouting',
  'assistantMode',
  'pluginSelections',
  'sessionApprovalRules',
  'subscriptionBillingOverride',
]);
const CARRIED_WHEN_TYPED: ReadonlySet<string> = new Set([
  ...CARRIED_FIELDS,
  ...CARRIED_FROM_CHAT,
]);
const FILE_FIELDS: ReadonlySet<string> = new Set([
  'fileReferences',
  'attachmentPaths',
  'attachmentPromptContexts',
]);
const CARRIED_FOR_MAIN: ReadonlySet<string> = new Set([
  ...CARRIED_FIELDS,
  ...FILE_FIELDS,
]);
const CARRIED_WHEN_TYPED_WITH_FILES: ReadonlySet<string> = new Set([
  ...CARRIED_WHEN_TYPED,
  ...FILE_FIELDS,
]);
const CARRIED_WITH_WATCHER: ReadonlySet<string> = new Set([
  ...CARRIED_WHEN_TYPED,
  'hiddenContext',
  'watcherFired',
  'watcherDeliveryId',
  'initiationSource',
  'botModeOrigins',
  'botModeOriginsUnrecorded',
  'autoResume',
  'resumesInterruptedTurn',
]);
const CARRIED_WITH_SCHEDULE: ReadonlySet<string> = new Set([
  ...CARRIED_WHEN_TYPED,
  'initiationSource',
  'automationName',
  'nativeAutomationScheduleId',
  'nativeAutomationRunInputId',
  'botModeOrigins',
]);
const CARRIED_WITH_SENDER: ReadonlySet<string> = new Set([
  ...CARRIED_FOR_MAIN,
  'agentSent',
  'agentSenderProvenance',
  'hiddenContext',
  'watcherFired',
  'watcherDeliveryId',
  'initiationSource',
  'automationName',
  'nativeAutomationScheduleId',
  'nativeAutomationRunInputId',
  'botModeOrigins',
  'botModeOriginsUnrecorded',
  'autoResume',
  'resumesInterruptedTurn',
]);
const CARRIED_WITH_SCHEDULED_FILES: ReadonlySet<string> = new Set([
  ...CARRIED_WITH_SENDER,
  ...CARRIED_FROM_CHAT,
]);
const MODEL_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'speed',
  'fastMode',
  'contextWindow',
]);

const empty = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === false ||
  (Array.isArray(value)
    ? value.length === 0
    : typeof value === 'object' && Object.values(value).every(empty));

const carries = (
  value: object,
  fields: ReadonlySet<string>,
  harmless: Readonly<Record<string, string>> = {},
): boolean =>
  Object.entries(value).every(
    ([field, entry]) =>
      fields.has(field) || empty(entry) || harmless[field] === entry,
  );

export function queuedRepoId(request: QueuedRequest): string | undefined {
  return request.selectedRepoId === WORKSPACE_ROOT_REPO_ID
    ? undefined
    : request.selectedRepoId;
}

export const savedByOldApp = (request: QueuedRequest): boolean =>
  request.approvalMode !== undefined;

const modelNamesPayer = (chat: ChatTab): boolean =>
  (chat.executionHarness ?? chat.providerType) === 'opencode';

const isOldWakeUp = (request: QueuedRequest): boolean =>
  savedByOldApp(request) && onlyAWatcherSent(request);

const creditsEnded = (request: QueuedRequest): boolean =>
  request.aiCreditsRouting?.active === true &&
  chatTurnBillingChoice(request, Date.now())?.kind !== 'ai_credits';

function payerMoved(request: QueuedRequest, chat: ChatTab): boolean {
  const saved = chatTurnBillingChoice(request, Date.now());
  const now = chatTurnBillingChoice(chat, Date.now());
  if (onlyAWatcherSent(request)) {
    if (creditsEnded(request)) return true;
    if (saved?.kind === 'default' && now?.kind === 'subscription') return false;
  }
  return !sameChatTurnBillingChoice(saved, now);
}

export function oldWakeUpPayer(
  request: QueuedRequest,
  chat: ChatTab,
): 'ai_credits' | 'own_while_credits_are_off' | 'own' | undefined {
  if (!isOldWakeUp(request) || modelNamesPayer(chat)) return undefined;
  const now = chatTurnBillingChoice(chat, Date.now())?.kind;
  if (now === 'ai_credits') return now;
  return now === 'subscription' &&
    chatTurnBillingChoice(request, Date.now())?.kind === 'default'
    ? 'own_while_credits_are_off'
    : 'own';
}

export const oldWakeUpDenyRules = (
  request: QueuedRequest,
  chat: ChatTab,
): readonly ApprovalRule[] =>
  isOldWakeUp(request)
    ? sendDenyRulesBeyond(
        chat.sessionApprovalRules ?? [],
        request.sessionApprovalRules,
      )
    : [];

export function oldRowBilling(
  request: QueuedRequest,
  chat: ChatTab,
): CoreChatTurnBilling | undefined {
  if (!savedByOldApp(request) || modelNamesPayer(chat)) return undefined;
  const choice = chatTurnBillingChoice(chat, Date.now());
  if (choice?.kind === 'ai_credits')
    return { from: 'composer', displayed: 'ai_credits', choice };
  return choice?.kind === 'subscription'
    ? { from: 'composer', displayed: 'subscription', choice }
    : undefined;
}

export function unstatedWatcherBilling(
  request: QueuedRequest,
  stored: unknown,
): CoreChatTurnBilling | undefined {
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(stored).data;
  return intent &&
    !intent.billing &&
    !savedByOldApp(request) &&
    !isBotProjectId(request.projectId) &&
    onlyAWatcherSent(request)
    ? { from: 'no_composer', sender: 'watcher-delivery' }
    : undefined;
}

export function oldRowRefusal(
  request: QueuedRequest,
  chat: ChatTab,
  scope: { readonly projectId: string; readonly worktreeId: string },
): string | undefined {
  if (!savedByOldApp(request)) return undefined;
  const { assistantMode } = request;
  const inEditor =
    isWorkflowAssistantProject(scope.projectId) &&
    isWorkflowAssistantScopeId(scope.worktreeId);
  if (
    assistantMode !== undefined &&
    assistantMode !== 'default' &&
    !(assistantMode === 'pipeline-editor' && inEditor)
  )
    return OLD_ROW_SETTINGS;
  const [asked, now] = [request, chat].map(({ pluginSelections }) =>
    desktopSharedPluginSelectionsNormalizer(pluginSelections),
  );
  if (
    onlyAScheduleSent(request) &&
    request.pluginSelections !== undefined &&
    !pluginSelectionsEqual(asked, now)
  )
    return OLD_ROW_SETTINGS;
  if (!modelNamesPayer(chat) && payerMoved(request, chat)) return OLD_ROW_PAYER;
  if (onlyAWatcherSent(request)) return undefined;
  const held = new Set(
    chat.sessionApprovalRules?.map((rule) => stableStringify(rule)),
  );
  return request.sessionApprovalRules?.some(
    (rule) => rule.behavior !== 'allow' && !held.has(stableStringify(rule)),
  )
    ? OLD_ROW_RULES
    : undefined;
}

export function oldRowJoinsTurn(
  request: QueuedRequest,
  chat: ChatTab,
  turn: {
    readonly intent: CoreChatTurnLaunchIntent | undefined;
    readonly provider: string;
    readonly runsInApp: boolean;
    readonly billed: boolean | undefined;
  },
): boolean {
  const { intent, provider, runsInApp, billed } = turn;
  if (!intent || modelNamesPayer(chat)) return false;
  if ((request.planMode || chat.planMode) && intent.mode?.planMode !== true)
    return false;
  if (oldWakeUpDenyRules(request, chat).length > 0) return false;
  const readsNewRules =
    !runsInApp &&
    (provider === 'claude' ||
      (provider === 'codex' && intent.approval.mode !== 'full-access'));
  if (
    !readsNewRules &&
    request.sessionApprovalRules?.some(({ behavior }) => behavior !== 'allow')
  )
    return false;
  const shown =
    intent.billing?.from === 'composer' &&
    intent.billing.displayed !== 'pending'
      ? intent.billing
      : undefined;
  const onCredits =
    billed ?? (shown ? shown.displayed === 'ai_credits' : undefined);
  const wanted = chatTurnBillingChoice(request, Date.now());
  if (!wanted || onCredits !== (wanted.kind === 'ai_credits')) return false;
  return intent.billing?.from === 'composer'
    ? sameChatTurnBillingChoice(wanted, intent.billing.choice)
    : !onCredits;
}

export function chatLoadsMoreTools(
  request: QueuedRequest,
  chat: ChatTab,
): boolean | undefined {
  if (!savedByOldApp(request)) return undefined;
  return (
    chat.deferredToolsAllowed !== false &&
    request.deferredToolsAllowed !== false
  );
}

export function withSavedSettings(
  request: QueuedRequest,
  record: Pick<ChatTurnLaunchAttemptRecord, 'pendingSystemInstructionIds'>,
  intent: CoreChatTurnLaunchIntent,
): QueuedRequest {
  const delivered = new Set(record.pendingSystemInstructionIds);
  return {
    ...request,
    approvalMode: request.approvalMode ?? intent.approval.mode,
    pendingSystemInstructions: request.pendingSystemInstructions?.filter(
      ({ id }) => !delivered.has(id),
    ),
  };
}

export type QueuedRowForMain = 'files' | 'sender';

export function queuedRowLaunch(
  request: QueuedRequest,
  cwdRootId: string,
):
  | {
      readonly intent: CoreChatTurnLaunchIntent;
      readonly forMain?: QueuedRowForMain;
      readonly hiddenContext?: ChatTurnLaunchAttemptRecord['hiddenContext'];
      readonly automation?: Pick<
        ChatTurnLaunchAttemptRecord,
        'automatic' | 'automationRun'
      >;
    }
  | undefined {
  if (needsMainsChecks(request)) {
    const sent = rowIntent(request, cwdRootId, CARRIED_WITH_SENDER);
    return sent && { intent: sent, forMain: 'sender' };
  }
  const watcher = onlyAWatcherSent(request);
  const schedule = onlyAScheduleSent(request);
  const automation = schedule && {
    automation: { automatic: true as const, automationRun: true as const },
  };
  const context = watcher ? request.hiddenContext : undefined;
  const seen = CoreChatMessageSendHostSendSchema.shape.hiddenContext.safeParse(
    context?.text ? { kind: context.kind, text: context.text } : undefined,
  );
  if (!seen.success) return undefined;
  const own = rowIntent(
    request,
    cwdRootId,
    watcher
      ? CARRIED_WITH_WATCHER
      : schedule
        ? CARRIED_WITH_SCHEDULE
        : CARRIED_WHEN_TYPED,
  );
  if (own)
    return {
      intent: own,
      ...(seen.data && { hiddenContext: seen.data }),
      ...automation,
    };
  const files = Object.entries(request).some(
    ([field, value]) => FILE_FIELDS.has(field) && !empty(value),
  );
  const intent = files
    ? rowIntent(
        request,
        cwdRootId,
        watcher
          ? CARRIED_WITH_SENDER
          : schedule
            ? CARRIED_WITH_SCHEDULED_FILES
            : CARRIED_WHEN_TYPED_WITH_FILES,
      )
    : undefined;
  return (
    intent && {
      intent,
      forMain: 'files',
      ...(seen.data && { hiddenContext: seen.data }),
      ...automation,
    }
  );
}

export function queuedRowIntent(
  request: QueuedRequest,
  cwdRootId: string,
): CoreChatTurnLaunchIntent | undefined {
  return rowIntent(request, cwdRootId, CARRIED_WHEN_TYPED);
}

function rowIntent(
  request: QueuedRequest,
  cwdRootId: string,
  carried: ReadonlySet<string>,
): CoreChatTurnLaunchIntent | undefined {
  const config = request.modelConfig;
  if (
    request.approvalMode === undefined ||
    !carries(request, carried, {
      initiationSource: 'user',
      interfaceMode: 'canopy',
    }) ||
    (config !== undefined && !carries(config, MODEL_CONFIG_FIELDS)) ||
    (request.thinkingLevel !== undefined &&
      config?.thinkingLevel !== undefined &&
      request.thinkingLevel !== config.thinkingLevel)
  )
    return undefined;
  const intent = CoreChatTurnLaunchIntentSchema.safeParse({
    cwdRootId,
    ...turnStartChoices(
      'modelSelectionMode' in request
        ? {
            ...request,
            model: undefined,
            providerType: undefined,
            executionHarness: undefined,
          }
        : request,
    ),
    approval: { mode: request.approvalMode, policyRevision: 0 },
    mode: {
      planMode: request.planMode || null,
      codexProposalMode: request.codexProposalMode ?? null,
    },
    capabilities: {
      deferredToolsAllowed: request.deferredToolsAllowed ?? null,
    },
    ...(request.inputMode && { inputMode: request.inputMode }),
    ...(request.startFreshSession && { startFresh: true }),
    reseed: request.codexReconstructionSeedId !== undefined,
  });
  return intent.success ? intent.data : undefined;
}
