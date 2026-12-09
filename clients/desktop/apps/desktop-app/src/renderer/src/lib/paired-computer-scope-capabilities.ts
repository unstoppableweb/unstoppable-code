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

/**
 * What a paired computer's delivery row offers (CAN-8532): that computer's
 * `deliveryActions` but the draft autosave, so text reaches it only on an
 * explicit Save or Close here. Without an edit session token a draft saved
 * here could land on an editor that computer reopened meanwhile.
 */
export const PAIRED_DELIVERY_ROW_ACTIONS: ReadonlySet<ChatInputDeliveryAction> =
  new Set(
    [...ONE_WINDOW_DELIVERY_ACTIONS].filter(
      (action) => action !== 'save-draft',
    ),
  );

/**
 * A row on a computer that announces `deliveryEditTokens` (CAN-8815): the
 * autosave too, since that computer refuses a draft from a session it ended.
 */
export const PAIRED_TOKENED_DELIVERY_ROW_ACTIONS: ReadonlySet<ChatInputDeliveryAction> =
  ONE_WINDOW_DELIVERY_ACTIONS;

/**
 * The one-window capabilities a paired computer announces that open
 * controls here (CAN-8345). The one place the composer's paired
 * gate reads them: a capability that opens another control joins this list
 * and maps to its flags in `buildPairedComputerScopeCapabilities`.
 *
 * - `composer`: the paired model list and approval mode, read-only
 * - `send`: text-only send and exact Stop
 * - `settings`: the model picker and Auto
 * - `modes`: the thinking level and Codex speed (CAN-8142)
 * - `readState`: the tab menu's Mark as read and Mark as unread (CAN-8515)
 * - `pluginCatalog`: that computer's plugin catalog, which with `settings`
 *   opens the chat's plugin picker (CAN-8379)
 * - `planReview`: with `send`, Approve on the chat's plan card (CAN-8569)
 * - `planRevise`: Approve and Revise on a Codex plan's card, whose revision
 *   that computer then holds to a new proposal (CAN-8901)
 * - `planAntigravity`: Approve on an Antigravity plan's card, whose approval
 *   that computer's plan write takes (CAN-8904)
 * - `answerApprovals`: Allow once, Deny and Deny and stop on its tool
 *   approvals, and Deny on its secret approvals (CAN-8566)
 * - `answerQuestions`: answers to its questions, except secret ones
 *   (CAN-8566)
 * - `createChat`: New chat, from `+` and ⌘/Ctrl+T (CAN-8567)
 * - `queue`: a queued row's Cancel, Steer and move (CAN-8532)
 * - `queueEdit`: a queued row's Edit (CAN-8586)
 * - `queueRunNow`: a queued row's Run now (CAN-9145)
 * - `activityReads`: its task's live background tasks, read only (CAN-7777)
 * - `deliveryActions`: a delivery row's Resend and editor (CAN-8532)
 * - `deliveryEditTokens`: with it, the editor's session token and autosave
 *   (CAN-8815)
 * - `terminal`: the task's shells there, in this window's terminal panel
 *   (CAN-7779)
 * - `delegationPages`: a delegated agent card's child transcript, read only
 *   (CAN-9185)
 * - `workflowRuns`: its chats' workflow runs, which open the Subagents panels
 *   read only (CAN-9433)
 */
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

/** Which composer capabilities the paired computer announced. */
export type PairedComputerScopeOptions = Readonly<
  Partial<Record<PairedComposerCapability, boolean>>
>;

/**
 * The scope options a paired computer announced, read through `announced`
 * (whether it announced one capability) for each in
 * {@link PAIRED_COMPOSER_CAPABILITIES}.
 */
export function announcedPairedComputerScopeOptions(
  announced: (capability: PairedComposerCapability) => boolean,
): PairedComputerScopeOptions {
  const options: Partial<Record<PairedComposerCapability, boolean>> = {};
  for (const capability of PAIRED_COMPOSER_CAPABILITIES)
    options[capability] = announced(capability);
  return options;
}

/**
 * The Activity sections a task on another computer shows (CAN-7777): its
 * agent tasks, from its chats' transcripts; its background processes, whose
 * live status that computer serves under `activityReads`; its summary and
 * tracked plans, read-only, served the same way; and its pull request,
 * read-only, served under `pullRequestReads` (CAN-7778). An older computer
 * shows each as needing an update. Every other section reads this computer's
 * checkout, projects or settings, so it stays off until a capability serves
 * it from that computer.
 */
const PAIRED_ACTIVITY_SECTION_IDS: readonly string[] = [
  'summary',
  'todo',
  'background-processes',
  'pull-request',
  'plans',
];

/**
 * Allowlist-only capability set for a paired computer's chat scope in
 * one-window mode (CAN-7767).
 *
 * Built from an allowlist rather than copying desktop capabilities: any
 * capability added to desktop later stays off for paired computers until
 * explicitly enabled here.
 *
 * Supported in CAN-7767:
 * - Transcript read & live streaming, text-only send, exact Stop
 * - Read-only paired model list and read-only approval mode (`composer`)
 * - The model picker and Auto (`settings`, CAN-8345)
 * - The thinking level and Codex speed (`modes`, CAN-8142), one setting
 *   per change
 * - Plugin selections from that computer's own catalog (`settings` with
 *   `pluginCatalog`, CAN-8379)
 * - Approving the chat's waiting plan (`send` with `planReview`, CAN-8569)
 * - Tool approvals answered once (`answerApprovals`, CAN-8566); without it
 *   they stay read-only
 * - Ask-user questions answered (`answerQuestions`, CAN-8566); without it,
 *   and for a secret question or secret request always, they stay read-only.
 *   Skip stays off: that computer serves no dismissal
 * - New chat (`createChat`, CAN-8567), created by that computer
 * - A queued row's Cancel, Steer and move (`queue`, CAN-8532)
 * - A queued row's Edit (`queueEdit`, CAN-8586)
 * - A queued row's Run now (`queueRunNow`, CAN-9145)
 *
 * Deferred (explicitly `false` so UI hides them rather than calling local IPC):
 * - Renaming and closing chat tabs: that computer renames and archives them
 * - Approval-mode settings (`CAN-8345` B2)
 * - Session approval rules (`CAN-8629`), skipping questions and secret entry
 * - Plan mode (`CAN-8360`), attachments, file mentions, files, browser, etc.
 */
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
    // Its shells run there (CAN-7779); nothing here runs one for it.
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
    // Its summary, read-only, from that computer (CAN-7777).
    taskSummary: true,
    ledger: false,
    ledgerLocal: false,
    chatVisuals: false,
    costInsights: false,
    sessionBreakdown: false,
    activitySectionIds: PAIRED_ACTIVITY_SECTION_IDS,
    wholeWorktreeDiff: false,
    // A delegate card's child transcript, read there (CAN-9185).
    ...(options.delegationPages === true
      ? { delegationTranscriptReads: true, delegationBlockReads: true }
      : {}),
    // Its workflow runs, read only; every other viewer action stays off.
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

/**
 * Which of this computer's plugin controls a chat's composer offers
 * (CAN-8379). The Plugins modal and the inline plugin pick read this
 * computer's plugins and write its selections, so a paired computer's chat
 * gets neither, even once its scope allows plugin selections: it picks from
 * that computer's own catalog. A cloud chat has its own picker too.
 */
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

/**
 * The plan sources a paired chat's card always approves (CAN-8569). A Codex
 * plan joins them where that computer holds a revision to a new proposal
 * (`planRevise`, CAN-8901); otherwise a revision sent from here could be
 * answered in prose and the old plan approved. An Antigravity plan joins
 * them where that computer's plan write takes it (`planAntigravity`,
 * CAN-8904); it has no proposal mode, as every plan-mode reply but a bare
 * question is a new proposal. An OpenCode plan approves through an atomic
 * send this window doesn't make (CAN-8661). A Cursor plan isn't approved,
 * as desktop doesn't implement it locally either (CAN-8962); its card
 * revises as this computer's does (CAN-9377).
 */
const PAIRED_APPROVAL_SOURCES: ReadonlySet<string> = new Set([
  'claude',
  'ollama',
]);

/**
 * Whether a chat's runtime holds input queued ahead of a new send, including
 * a send still being admitted, whose row comes before its status or ID.
 */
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

/**
 * Whether a paired card names an approval that computer takes: its request
 * and tracked plan are scoped to one paired computer (CAN-8739), and their
 * ids there fit the approval.
 */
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

/**
 * The paired chat's waiting plan, on its card (CAN-8569). Without
 * `planReview` the card says where to approve and takes no answer: a host
 * that doesn't announce it fails closed, and so does any plan but Claude's
 * or Ollama's (`PAIRED_APPROVAL_SOURCES`), Codex's where that computer
 * announces `planRevise`, or Antigravity's where it announces
 * `planAntigravity`. Open
 * plan reads this computer's plans, so a paired chat never offers it. While
 * a turn runs there (a revision) the card is hidden, so Stop stays. Approve
 * also needs what that computer's Remote Control projection needs
 * (`projectRemoteControlPlanReview`): plan mode, a pending tracked plan of
 * the same source (its own, not a default), and the request, plan and
 * revision that identify it.
 */
export function pairedPlanCard(chat: {
  readonly paired: boolean;
  readonly planReview: boolean;
  /** That computer holds a revision to a new proposal (`planRevise`). */
  readonly revisionRequiresProposal?: boolean;
  /** That computer's plan write takes an Antigravity plan (`planAntigravity`). */
  readonly antigravityPlanApproval?: boolean;
  readonly source: string | undefined;
  readonly tab: Partial<PersistedChatTab> | null | undefined;
  readonly turnActive?: boolean;
  /** That computer's chat holds queued input, which it sends first. */
  readonly queuedInput?: boolean;
}): {
  readonly readOnlyHint?: string;
  readonly openPlan: boolean;
  readonly hidden?: true;
} {
  if (!chat.paired) return { openPlan: true };
  if (chat.turnActive === true) return { hidden: true, openPlan: false };
  // A Cursor plan gets this computer's own card: revise it here, with
  // Implement unavailable, as no computer implements it yet (CAN-8962,
  // CAN-9377). Its revision is an ordinary send; Cursor has no proposal mode.
  if (chat.source === 'cursor')
    return chat.planReview &&
      chat.tab?.planMode === true &&
      chat.tab.pendingPlanExit?.source === 'cursor' &&
      chat.tab.trackedPlanReviewStatus === 'pending'
      ? { openPlan: false }
      : { readOnlyHint: 'Revise on the paired computer.', openPlan: false };
  // As the read-only question and approval prompts say it.
  return chat.planReview &&
    // Queued input goes first there, so that computer refuses the
    // implementation sent after the approval.
    chat.queuedInput !== true &&
    (PAIRED_APPROVAL_SOURCES.has(chat.source ?? '') ||
      (chat.source === 'codex' && chat.revisionRequiresProposal === true) ||
      (chat.source === 'antigravity' &&
        chat.antigravityPlanApproval === true)) &&
    chat.tab?.planMode === true &&
    // That computer refuses to implement in a chat now running on Cursor
    // (CAN-8704), so an approval there would lose the review.
    chat.tab.providerType !== 'cursor' &&
    chat.tab.executionHarness !== 'cursor' &&
    // Its terminal drives a terminal-backed chat, so that computer refuses
    // the implementation sent from here after the approval (CAN-8704).
    !isTerminalBackedInterfaceMode(chat.tab.interfaceMode) &&
    chat.tab.pendingPlanExit?.source === chat.source &&
    chat.tab.trackedPlanSource === chat.source &&
    chat.tab.trackedPlanReviewStatus === 'pending' &&
    pairedApprovalFits(chat.tab)
    ? { openPlan: false }
    : { readOnlyHint: 'Approve on the paired computer.', openPlan: false };
}

/**
 * Whether a read-only plan card holds the composer: it takes no note and
 * shows no send. A question asks before a plan, so an open question keeps
 * its own answer and send (CAN-8569).
 */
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
