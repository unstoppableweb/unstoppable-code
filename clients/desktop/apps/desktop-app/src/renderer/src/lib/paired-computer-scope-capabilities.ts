import type { CanopyCapabilities } from '@canopy/app-core';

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
 * - `answerApprovals`: Allow once, Deny and Deny and stop on its tool
 *   approvals, and Deny on its secret approvals (CAN-8566)
 * - `answerQuestions`: answers to its questions, except secret ones
 *   (CAN-8566)
 * - `createChat`: New chat, from `+` and ⌘/Ctrl+T (CAN-8567)
 * - `queue`: a queued row's Cancel, Steer and move (CAN-8532)
 */
export const PAIRED_COMPOSER_CAPABILITIES = [
  'composer',
  'send',
  'settings',
  'modes',
  'readState',
  'pluginCatalog',
  'answerApprovals',
  'answerQuestions',
  'createChat',
  'queue',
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
 * agent tasks, which its chats' transcripts already carry to this window.
 * Every other section reads this computer's checkout, projects or settings,
 * so it stays off until a capability serves it from that computer. Its
 * background processes wait for their live status from that computer
 * (CAN-7777 part 4): from the transcript alone a finished one reads running.
 */
const PAIRED_ACTIVITY_SECTION_IDS: readonly string[] = ['todo'];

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
 * - Tool approvals answered once (`answerApprovals`, CAN-8566); without it
 *   they stay read-only
 * - Ask-user questions answered (`answerQuestions`, CAN-8566); without it,
 *   and for a secret question or secret request always, they stay read-only.
 *   Skip stays off: that computer serves no dismissal
 * - New chat (`createChat`, CAN-8567), created by that computer
 * - A queued row's Cancel, Steer and move (`queue`, CAN-8532)
 *
 * Deferred (explicitly `false` so UI hides them rather than calling local IPC):
 * - Renaming and closing chat tabs: that computer renames and archives them
 * - A queued row's Edit and Run now (`CAN-8586`)
 * - Approval-mode settings (`CAN-8345` B2)
 * - Session approval rules (`CAN-8629`), skipping questions and secret entry
 * - Plan mode (`CAN-8360`), attachments, file mentions, files, terminal, browser, etc.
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
    terminalPty: false,
    fileSystemAccess: 'none',
    pipelines: 'read-only',
    overviewNotifications: false,
    nativeWorktreeOpen: false,
    inAppBrowserPanel: false,
    automations: false,
    chatWorkflows: {
      planMode: false,
      planReview: false,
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
    chatQueueEdits: false,
    chatQueueCancel: options.queue === true,
    chatQueueSteerAndMove: options.queue === true,
    chatResetToPoint: false,
    chatAttachments: false,
    chatFileMentions: false,
    chatInterfaceModes: false,
    chatContextUsage: false,
    chatSessionTransfer: false,
    chatTranscriptSearch: false,
    chatReadState: options.readState === true,
    chatArchives: false,
    taskSummary: false,
    ledger: false,
    ledgerLocal: false,
    chatVisuals: false,
    costInsights: false,
    sessionBreakdown: false,
    activitySectionIds: PAIRED_ACTIVITY_SECTION_IDS,
    wholeWorktreeDiff: false,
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
 * A paired chat's waiting plan, on its card (CAN-8569). From this window the
 * card is read-only for now: it says where to approve, keeps Copy and close,
 * and takes no answer. Approving from here arrives with that computer's
 * `planReview` (CAN-8569 part 3). Open plan reads this computer's plans, so
 * a paired chat never offers it. While a turn runs there the card is hidden,
 * so Stop stays.
 */
export function pairedPlanCard(chat: {
  readonly paired: boolean;
  readonly turnActive?: boolean;
}): {
  readonly readOnlyHint?: string;
  readonly openPlan: boolean;
  readonly hidden?: true;
} {
  if (!chat.paired) return { openPlan: true };
  if (chat.turnActive === true) return { hidden: true, openPlan: false };
  // As the read-only question and approval prompts say it.
  return { readOnlyHint: 'Approve on the paired computer.', openPlan: false };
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
