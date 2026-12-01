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
 */
export const PAIRED_COMPOSER_CAPABILITIES = [
  'composer',
  'send',
  'settings',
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
 * - Read-only pending approval requests and ask-user prompts
 *
 * Deferred (explicitly `false` so UI hides them rather than calling local IPC):
 * - New Chat / tab lifecycle / rename (`CAN-7907`)
 * - Queue edit, steer, Run now, reorder, cancel (`CAN-7877`)
 * - Thinking / fast-mode / approval-mode settings (`CAN-8142`) and plugin
 *   selections (`CAN-8345` B2)
 * - Answering approvals & questions (`CAN-7865`)
 * - Mark read / unread (`CAN-7866`)
 * - Plan mode, attachments, file mentions, files, terminal, browser, etc.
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
    chatApprovalRespond: false,
    chatModelChange: options.settings === true,
    chatSend: options.send === true,
    chatTabCreation: false,
    chatThinkingLevel: false,
    chatFastMode: false,
    chatTabFork: false,
    chatTaskFork: false,
    chatRootTabLifecycle: false,
    chatPluginSelections: false,
    chatQueueEdits: false,
    chatQueueCancel: false,
    chatResetToPoint: false,
    chatAttachments: false,
    chatFileMentions: false,
    chatInterfaceModes: false,
    chatContextUsage: false,
    chatSessionTransfer: false,
    chatTranscriptSearch: false,
    chatReadState: false,
    chatArchives: false,
    taskSummary: false,
    ledger: false,
    ledgerLocal: false,
    chatVisuals: false,
    costInsights: false,
    sessionBreakdown: false,
    activitySectionIds: [],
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
