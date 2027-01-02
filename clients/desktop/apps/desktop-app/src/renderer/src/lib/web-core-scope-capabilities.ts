import type { CanopyCapabilities } from '@canopy/app-core';
import {
  CLIENT_FEATURE_FLAGS,
  type ClientFeatureFlagKey,
} from '@canopy/protocol/feature-flags';

export interface WebCoreScopeOptions {
  readonly durableTerminals: boolean;
  readonly costInsights?: boolean;
  readonly sessionBreakdown?: boolean;
  readonly taskFork?: boolean;
  readonly delegationTranscriptReads?: boolean;
  readonly delegationStop?: boolean;
  readonly cloudSubagentPanels?: boolean;
}

export function cloudTerminalsEnabled(
  isEnabled: (key: ClientFeatureFlagKey) => boolean,
): boolean {
  return isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopCloudChats.key);
}

function buildWebCoreScopeCapabilities(
  host: CanopyCapabilities,
  options: WebCoreScopeOptions,
): CanopyCapabilities {
  return {
    routing: host.routing,
    voice: host.voice,
    settingsScope: host.settingsScope,
    ...(host.imageClipboard === true ? { imageClipboard: true } : {}),
    ...(host.accountOrganizationSettings === true
      ? { accountOrganizationSettings: true }
      : {}),
    ...(host.referencePreviews === true ? { referencePreviews: true } : {}),
    ...(host.cloudCapabilityLinks === true
      ? { cloudCapabilityLinks: true }
      : {}),
    ...(host.cloudReachBack === true ? { cloudReachBack: true } : {}),
    cloudWorkspaceFileWrite: true,
    localExecution: false,
    terminalPty: options.durableTerminals,
    fileSystemAccess: 'read-write',
    pipelines: 'read-only',
    overviewNotifications: false,
    nativeWorktreeOpen: false,
    chatWorkflows: {
      planMode: false,
      planReview: false,
      deferredCapabilities: false,
      independentFork: false,
      interruptedTurnResume: false,
    },
    automations: false,
    chatApprovalMode: false,
    chatApprovalRespond: true,
    chatQuestionAnswer: true,
    chatQuestionDismiss: true,
    chatSecretAnswers: true,
    chatModelChange: true,
    chatTabCreation: true,
    chatThinkingLevel: true,
    chatFastMode: true,
    chatTabFork: false,
    ...(options.taskFork === true ? { chatTaskFork: true } : {}),
    chatRootTabLifecycle: false,
    chatPluginSelections: true,
    chatQueueEdits: true,
    chatQueueCancel: true,
    chatQueueSteerAndMove: false,
    chatResetToPoint: false,
    chatAttachments: true,
    chatFileMentions: false,
    chatInterfaceModes: false,
    chatContextUsage: true,
    chatSessionTransfer: false,
    chatTranscriptSearch: true,
    chatReadState: false,
    chatArchives: false,
    taskSummary: false,
    ledger: false,
    ledgerLocal: false,
    costInsights: options.costInsights === true,
    sessionBreakdown: options.sessionBreakdown === true,
    ...(options.delegationTranscriptReads === true
      ? { delegationTranscriptReads: true }
      : {}),
    ...(options.delegationStop === true ? { delegationStop: true } : {}),
    ...(options.cloudSubagentPanels === true ? { subagentPanels: true } : {}),
    activitySectionIds: [
      'todo',
      'background-processes',
      'attachments',
      'workspace-files',
      'mcp-servers',
      ...(options.costInsights === true ? ['cost'] : []),
    ],
    wholeWorktreeDiff: false,
  };
}

const cache = new WeakMap<
  CanopyCapabilities,
  Map<string, CanopyCapabilities>
>();

export function webCoreScopeCapabilities(
  host: CanopyCapabilities,
  options: WebCoreScopeOptions = { durableTerminals: false },
): CanopyCapabilities {
  let entry = cache.get(host);
  if (entry === undefined) {
    entry = new Map();
    cache.set(host, entry);
  }
  const key = `${String(options.durableTerminals)}:${String(options.costInsights === true)}:${String(options.sessionBreakdown === true)}:${String(options.taskFork === true)}:${String(options.delegationTranscriptReads === true)}:${String(options.delegationStop === true)}:${String(options.cloudSubagentPanels === true)}`;
  let capabilities = entry.get(key);
  if (capabilities === undefined) {
    capabilities = buildWebCoreScopeCapabilities(host, options);
    entry.set(key, capabilities);
  }
  return capabilities;
}
