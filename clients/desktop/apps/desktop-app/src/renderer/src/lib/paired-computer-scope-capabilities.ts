import type { CanopyCapabilities } from '@canopy/app-core';

/**
 * The one-window capabilities a paired computer announces that open
 * composer controls here (CAN-8345). The one place the composer's paired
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
 */
export const PAIRED_COMPOSER_CAPABILITIES = [
  'composer',
  'send',
  'settings',
  'modes',
  'readState',
  'pluginCatalog',
  'answerApprovals',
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
 * - Read-only ask-user prompts and secret entry (`false` until CAN-8566's
 *   question answers; secrets never)
 *
 * Deferred (explicitly `false` so UI hides them rather than calling local IPC):
 * - New Chat / tab lifecycle / rename (`CAN-7907`)
 * - Queue edit, steer, Run now, reorder, cancel (`CAN-7877`)
 * - Approval-mode settings (`CAN-8345` B2)
 * - Session approval rules (`CAN-8629`) and answering questions (`CAN-8566`)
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
    chatQuestionAnswer: false,
    chatQuestionDismiss: false,
    chatSecretAnswers: false,
    chatModelChange: options.settings === true,
    chatSend: options.send === true,
    chatTabCreation: false,
    chatThinkingLevel: options.modes === true,
    chatFastMode: options.modes === true,
    chatTabFork: false,
    chatTaskFork: false,
    chatRootTabLifecycle: false,
    chatPluginSelections:
      options.settings === true && options.pluginCatalog === true,
    chatQueueEdits: false,
    chatQueueCancel: false,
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
