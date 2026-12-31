import type { CanopyCapabilities } from '@canopy/app-core';
import { ONE_WINDOW_DELIVERY_ACTIONS } from '@canopy/protocol/remote-control/channels';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import {
  isTerminalBackedInterfaceMode,
  type ChatRuntimeState,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  ChatPlanReviewApprovalSchema,
  type ChatInputDeliveryAction,
} from '@canopy/protocol/remote-control/shell';

export const PAIRED_DELIVERY_ROW_ACTIONS: ReadonlySet<ChatInputDeliveryAction> =
  new Set(
    [...ONE_WINDOW_DELIVERY_ACTIONS].filter(
      (action) => action !== 'save-draft',
    ),
  );

export const PAIRED_TOKENED_DELIVERY_ROW_ACTIONS: ReadonlySet<ChatInputDeliveryAction> =
  ONE_WINDOW_DELIVERY_ACTIONS;

export const PAIRED_COMPOSER_CAPABILITIES = [
  'composer',
  'send',
  'settings',
  'modes',
  'readState',
  'pluginCatalog',
  'planReview',
  'planRevise',
  'planAntigravity',
  'answerApprovals',
  'answerQuestions',
  'createChat',
  'queue',
  'activityReads',
  'deliveryActions',
  'queueEdit',
  'deliveryEditTokens',
  'queueRunNow',
  'terminal',
  'delegationPages',
  'workflowRuns',
] as const;

export type PairedComposerCapability =
  (typeof PAIRED_COMPOSER_CAPABILITIES)[number];

export type PairedComputerScopeOptions = Readonly<
  Partial<Record<PairedComposerCapability, boolean>>
>;

export function announcedPairedComputerScopeOptions(
  announced: (capability: PairedComposerCapability) => boolean,
): PairedComputerScopeOptions {
  const options: Partial<Record<PairedComposerCapability, boolean>> = {};
  for (const capability of PAIRED_COMPOSER_CAPABILITIES)
    options[capability] = announced(capability);
  return options;
}

const PAIRED_ACTIVITY_SECTION_IDS: readonly string[] = [
  'summary',
  'todo',
  'background-processes',
  'pull-request',
  'plans',
];

function buildPairedComputerScopeCapabilities(
  host: CanopyCapabilities,
  options: PairedComputerScopeOptions,
): CanopyCapabilities {
  return {
    routing: host.routing,
    voice: host.voice,
    settingsScope: host.settingsScope,
    ...(host.accountOrganizationSettings === true
      ? { accountOrganizationSettings: true }
      : {}),
    localExecution: false,
    terminalPty: options.terminal === true,
    fileSystemAccess: 'none',
    pipelines: 'read-only',
    overviewNotifications: false,
    nativeWorktreeOpen: false,
    inAppBrowserPanel: false,
    automations: false,
    chatWorkflows: {
      planMode: false,
      planReview: options.send === true && options.planReview === true,
      revisionRequiresProposal: options.planRevise === true,
      antigravityPlanApproval: options.planAntigravity === true,
      deferredCapabilities: false,
      independentFork: false,
      interruptedTurnResume: false,
    },
    chatApprovalMode: false,
    ...(options.composer === true ? { chatApprovalModeReadOnly: true } : {}),
    chatApprovalRespond: options.answerApprovals === true,
    chatQuestionAnswer: options.answerQuestions === true,
    chatQuestionDismiss: false,
    chatSecretAnswers: false,
    chatModelChange: options.settings === true,
    chatSend: options.send === true,
    chatTabCreation: options.createChat === true,
    chatTabManagement: false,
    chatThinkingLevel: options.modes === true,
    chatFastMode: options.modes === true,
    chatTabFork: false,
    chatTaskFork: false,
    chatRootTabLifecycle: false,
    chatPluginSelections:
      options.settings === true && options.pluginCatalog === true,
    chatQueueEdits: options.queueEdit === true,
    chatQueueRunNow: options.queueRunNow === true,
    chatQueueCancel: options.queue === true,
    chatQueueSteerAndMove: options.queue === true,
    chatDeliveryActions: options.deliveryActions === true,
    chatDeliveryEditTokens:
      options.deliveryActions === true && options.deliveryEditTokens === true,
    chatResetToPoint: false,
    chatAttachments: false,
    chatFileMentions: false,
    chatInterfaceModes: false,
    chatContextUsage: false,
    chatSessionTransfer: false,
    chatTranscriptSearch: false,
    chatReadState: options.readState === true,
    chatArchives: false,
    taskSummary: true,
    ledger: false,
    ledgerLocal: false,
    chatVisuals: false,
    costInsights: false,
    sessionBreakdown: false,
    activitySectionIds: PAIRED_ACTIVITY_SECTION_IDS,
    wholeWorktreeDiff: false,
    ...(options.delegationPages === true
      ? { delegationTranscriptReads: true, delegationBlockReads: true }
      : {}),
    ...(options.workflowRuns === true ? { subagentPanels: true } : {}),
  };
}

const cache = new WeakMap<
  CanopyCapabilities,
  Map<string, CanopyCapabilities>
>();

export function pairedComputerScopeCapabilities(
  host: CanopyCapabilities,
  options: PairedComputerScopeOptions = {},
): CanopyCapabilities {
  const key = PAIRED_COMPOSER_CAPABILITIES.map((capability) =>
    options[capability] === true ? '1' : '0',
  ).join('');
  let byKey = cache.get(host);
  if (!byKey) {
    byKey = new Map();
    cache.set(host, byKey);
  }
  const cached = byKey.get(key);
  if (cached) return cached;
  const built = buildPairedComputerScopeCapabilities(host, options);
  byKey.set(key, built);
  return built;
}

export function localComposerPluginControls(chat: {
  readonly canChangePluginSelections: boolean;
  readonly cloud: boolean;
  readonly paired: boolean;
}): { readonly modal: boolean; readonly inlinePick: boolean } {
  return {
    modal: !chat.cloud && !chat.paired,
    inlinePick: chat.canChangePluginSelections && !chat.cloud && !chat.paired,
  };
}

const PAIRED_APPROVAL_SOURCES: ReadonlySet<string> = new Set([
  'claude',
  'ollama',
]);

export function holdsQueuedInput(
  runtime:
    | Pick<ChatRuntimeState, 'status' | 'queuedMessageIds' | 'queuedMessages'>
    | undefined,
): boolean {
  return (
    runtime?.status === 'queued' ||
    (runtime?.queuedMessageIds.length ?? 0) > 0 ||
    (runtime?.queuedMessages?.length ?? 0) > 0
  );
}

function pairedApprovalFits(tab: Partial<PersistedChatTab>): boolean {
  const request = parseAuthorityQualifiedId(tab.pendingPlanExitRequestId ?? '');
  const plan = parseAuthorityQualifiedId(tab.trackedPlanId ?? '');
  return (
    request?.authority.kind === 'paired-computer' &&
    plan !== null &&
    plan.authorityId === request.authorityId &&
    ChatPlanReviewApprovalSchema.safeParse({
      requestId: request.localId,
      planId: plan.localId,
      revisionNumber: tab.latestRevisionNumber,
    }).success
  );
}

export function pairedPlanCard(chat: {
  readonly paired: boolean;
  readonly planReview: boolean;
  readonly revisionRequiresProposal?: boolean;
  readonly antigravityPlanApproval?: boolean;
  readonly source: string | undefined;
  readonly tab: Partial<PersistedChatTab> | null | undefined;
  readonly turnActive?: boolean;
  readonly queuedInput?: boolean;
}): {
  readonly readOnlyHint?: string;
  readonly openPlan: boolean;
  readonly hidden?: true;
} {
  if (!chat.paired) return { openPlan: true };
  if (chat.turnActive === true) return { hidden: true, openPlan: false };
  if (chat.source === 'cursor')
    return chat.planReview &&
      chat.tab?.planMode === true &&
      chat.tab.pendingPlanExit?.source === 'cursor' &&
      chat.tab.trackedPlanReviewStatus === 'pending'
      ? { openPlan: false }
      : { readOnlyHint: 'Revise on the paired computer.', openPlan: false };
  return chat.planReview &&
    chat.queuedInput !== true &&
    (PAIRED_APPROVAL_SOURCES.has(chat.source ?? '') ||
      (chat.source === 'codex' && chat.revisionRequiresProposal === true) ||
      (chat.source === 'antigravity' &&
        chat.antigravityPlanApproval === true)) &&
    chat.tab?.planMode === true &&
    chat.tab.providerType !== 'cursor' &&
    chat.tab.executionHarness !== 'cursor' &&
    !isTerminalBackedInterfaceMode(chat.tab.interfaceMode) &&
    chat.tab.pendingPlanExit?.source === chat.source &&
    chat.tab.trackedPlanSource === chat.source &&
    chat.tab.trackedPlanReviewStatus === 'pending' &&
    pairedApprovalFits(chat.tab)
    ? { openPlan: false }
    : { readOnlyHint: 'Approve on the paired computer.', openPlan: false };
}

export function readOnlyPlanHoldsComposer(composer: {
  readonly planCardOpen: boolean;
  readonly questionPromptOpen: boolean;
  readonly planReadOnlyHint: string | undefined;
}): boolean {
  return (
    composer.planCardOpen &&
    !composer.questionPromptOpen &&
    composer.planReadOnlyHint !== undefined
  );
}
