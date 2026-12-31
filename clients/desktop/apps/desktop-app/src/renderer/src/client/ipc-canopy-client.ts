import { VoiceSpeechAvailabilitySchema } from '@canopy/protocol/canopy-core';
import { withOrganizationIssueTrackerRefresh } from '@/stores/organizationIssueTrackerStore';
import {
  archiveImpactReadable,
  makeArchiveSchedulesYours,
} from '@/lib/archive-schedule-warning';
import type {
  ArchiveScheduleTarget,
  ArchiveScheduleImpact,
} from '@canopy/protocol/automations';
import {
  McpRemovalCandidatesResultSchema,
  InspectMcpRemovalResultSchema,
  ForceMcpRemovalWindowResultSchema,
  type InspectMcpRemovalRequest,
  type ForceMcpRemovalRequest,
} from '@canopy/protocol/mcp-removal';
import type { WorkflowsPanelClient } from '@canopy/app-core';
import { createOrchestratorSettingsDraftClient } from './orchestrator-settings-client';
import { isVoiceDictationPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type {
  AccountOrganizationSettingsApi,
  CanopyApi,
  FileTreeRoot,
  RecommendedConnectorsIpcFailure,
  VoiceCallApi,
} from '@canopy/desktop-shared/types';
import { getRemoteControlChatToolFamily } from '@canopy/desktop-shared/lib/remote-control-tool-family';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT,
  mayChangeCanopyCloudIdentity,
} from '@/lib/canopyCloudAccountChange';
import type {
  CanopyCapabilities,
  CanopyClient,
  ReviewApprovalsClient,
} from '@canopy/app-core';
import type {
  CreditsHandoffClient,
  HarnessSetupClient,
  MarketplaceSourcesClient,
  RecommendedConnectorsClient,
} from '@canopy/app-core/client';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  SettingsPaymentHandoffAvailability,
  SettingsPaymentHandoffResult,
} from '@canopy/protocol/settings/payment-handoff';
import { createIpcCanopyClient } from '@canopy/ipc-canopy-client';
import { attachRestoredIpcAppError } from '@canopy/protocol/app-errors/ipc-rejection';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { createAppError, toAppError } from '@canopy/protocol/app-errors';
import { canopyErrorDiagnostic } from '@canopy/protocol/canopy-core';
import { scopedFileOperationsFor } from '@/lib/files/workspace-file-source';
import type { RemoteIpcTransport } from '@canopy/protocol/remote-control';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import { subscribeToChatEvents } from '@/lib/chatEventFanout';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import {
  announcedPairedComputerScopeOptions,
  pairedComputerScopeCapabilities,
} from '@/lib/paired-computer-scope-capabilities';
import {
  pairedComputerHasCapability,
  pairedComputerLastAnnounced,
  usePairedComputerConnectionStore,
} from '@/stores/chat/paired-computer/connection-store';
import { isOneWindowEnabled } from '@/stores/oneWindowStore';
import { cloudProjectIsCowork } from '@/cloud-chats/cloud-project-kind';
import { isCoworkChatTarget } from '@/lib/cowork';
import { isLocalOnlyBuild, isSelfHostBuild } from '@/lib/local-only-build';
import { resolveIpcAppError } from '@/lib/ipc-app-error';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import {
  cloudTerminalsEnabled,
  webCoreScopeCapabilities,
} from '@/lib/web-core-scope-capabilities';
import {
  loadWebCoreServedOperations,
  webCoreServesChatFork,
  webCoreServesCost,
  webCoreServesDelegationPages,
  webCoreServesDelegationStop,
  webCoreServesSessionBreakdown,
  webCoreServesSubagentPanels,
} from '@/lib/web-core-served-operations';
import { recordTerminalOutputApplied } from '@/lib/renderer-diagnostics/recorder';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  createDesktopVoiceFeatures,
  createDesktopVoiceModeClient,
} from '@/lib/voice/desktop-voice-features';
import { subscribeAiCreditsAvailabilityInvalidation } from '@/lib/ai-credits-availability-events';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { createDesktopBotsClient } from '@/lib/bots/desktop-bots-client';
import { createDesktopFeedbackReportClient } from './feedback-report-client';
import { createDesktopSharedArtifactsClient } from '@/lib/shared-artifacts/desktop-shared-artifacts-client';
import { ipcTranscriptReadClient } from './ipc-transcript-read-client';
import {
  deleteTrackedPlan,
  getTrackedPlan,
  updateTrackedPlan,
} from './desktop-plan-client';
import { createIpcMarketplaceSourcesClient } from './ipc-marketplace-sources-client';
import {
  createCanopyCloudAccountIdSource,
  createDesktopSettingsClient,
} from './account-organization-settings-client';
import { registerHostedSettingsCanopyClient } from './hosted-settings-client-registry';

export function createDesktopCapabilities(
  platform: NodeJS.Platform,
  organizationOperations: Pick<
    CanopyCapabilities,
    | 'personalOrganizationUpgrade'
    | 'organizationInvites'
    | 'personalProjectConversion'
  > = {},
  hostedSettings: Pick<CanopyCapabilities, 'accountOrganizationSettings'> = {},
  localOnlyBuild = isLocalOnlyBuild(),
  selfHostBuild = isSelfHostBuild(),
): CanopyCapabilities {
  const capabilities = createNormalDesktopCapabilities(
    platform,
    organizationOperations,
    hostedSettings,
  );
  if (localOnlyBuild) {
    return { ...capabilities, ...LOCAL_ONLY_DESKTOP_CAPABILITY_OVERRIDES };
  }
  return selfHostBuild
    ? { ...capabilities, ...SELF_HOST_DESKTOP_CAPABILITY_OVERRIDES }
    : capabilities;
}

const SELF_HOST_DESKTOP_CAPABILITY_OVERRIDES = {
  remoteImages: false,
  agentVisualRemoteAssets: false,
  telemetrySharing: false,
} as const satisfies Partial<CanopyCapabilities>;

const LOCAL_ONLY_DESKTOP_CAPABILITY_OVERRIDES = {
  turnFeedback: false,
  cloudCapabilityLinks: false,
  cloudReachBack: false,
  accountOrganizationSettings: false,
  recommendedConnectors: false,
  personalOrganizationUpgrade: false,
  organizationInvites: false,
  personalProjectConversion: false,
  installUpdateEmails: false,
  artifactShareEmails: false,
  marketplaceOwnedAutomationShares: false,
  marketplaceOwnedShares: false,
  marketplaceSharedCollectionEdit: false,
  orgProjects: false,
  ledgerFeed: false,
  remoteImages: false,
  agentVisualRemoteAssets: false,
  cloudAccount: false,
  telemetrySharing: false,
} as const satisfies Partial<CanopyCapabilities>;

function createNormalDesktopCapabilities(
  platform: NodeJS.Platform,
  organizationOperations: Pick<
    CanopyCapabilities,
    | 'personalOrganizationUpgrade'
    | 'organizationInvites'
    | 'personalProjectConversion'
  >,
  hostedSettings: Pick<CanopyCapabilities, 'accountOrganizationSettings'>,
): CanopyCapabilities {
  return {
    feedbackReports: false,
    mcpRemoval:
      typeof window !== 'undefined' &&
      window.api?.remoteControl?.getContext().mode !== 'remote',
    mcpRemovalForce:
      typeof window !== 'undefined' &&
      window.api?.remoteControl?.getContext().mode !== 'remote',
    officialCodexPluginAdd:
      typeof window !== 'undefined' &&
      window.api?.remoteControl?.getContext().mode !== 'remote',
    bots:
      typeof window !== 'undefined' &&
      window.api?.remoteControl?.getContext().mode !== 'remote',
    orgProjects: true,
    feedbackDiagnostics: true,
    workspaceRecovery: true,
    sharedMultiRepo: true,
    harnessSetup: true,
    workEntryAutoDelete: 'manage',
    githubConnection: true,
    localExecution: true,
    embeddedOAuthBrowser: true,
    inAppBrowserPanel: true,
    repoRulesImport: true,
    scriptActions: true,
    scriptActionsShellAliases:
      typeof window === 'undefined' ||
      window.api?.remoteControl?.getContext().mode !== 'remote',
    onboardingTips: true,
    slackInterestTerms: true,
    claudeModAdmission: true,
    claudeModSurface: true,
    suggestions:
      typeof window === 'undefined' ||
      window.api?.remoteControl?.getContext().mode !== 'remote',
    marketplaceSources: true,
    marketplaceSourcePluginInstall: true,
    marketplaceSourceAdd: true,
    cloudCapabilityLinks: true,
    cloudReachBack: true,
    inlineCheckout: false,
    accountOrganizationSettings:
      hostedSettings.accountOrganizationSettings === true,
    recommendedConnectors:
      typeof window !== 'undefined' &&
      window.api?.recommendedConnectors !== undefined,
    terminalPty: true,
    terminalRename: true,
    terminalHistoryRefresh: true,
    fileSystemAccess: 'read-write',
    voice: isVoiceDictationPlatform(platform),
    voiceFeatures: true,
    voiceMode: true,
    settingsScope: 'full',
    pipelines: 'execute',
    routing: 'in-memory',
    overviewNotifications: true,
    sidebarActivityMode: true,
    searchPalette: { actions: true, workflows: true, content: true },
    chatDrafts: true,
    chatApprovalMode: true,
    chatApprovalRespond: true,
    chatQuestionAnswer: true,
    chatQuestionDismiss: true,
    chatSecretAnswers: true,
    chatModelChange: true,
    chatTabCreation: true,
    chatThinkingLevel: true,
    chatFastMode: true,
    chatTabFork: true,
    chatRootTabLifecycle: true,
    chatPluginSelections: true,
    chatQueueEdits: true,
    chatQueueCancel: true,
    chatResetToPoint: true,
    chatAttachments: true,
    chatFileMentions: true,
    chatInterfaceModes: true,
    chatContextUsage: true,
    chatSessionTransfer: true,
    chatTranscriptSearch: true,
    chatReadState: true,
    chatArchives: true,
    taskSummary: true,
    chatVisuals: true,
    imageClipboard: true,
    nativeWorktreeOpen: true,
    worktreePrAgentHelpers: true,
    marketplaceOwnedAutomationShares: true,
    marketplaceOwnedShares: true,
    marketplaceSharedCollectionEdit: true,
    customSkillEdit: true,
    automations: true,
    workflowsPanel: true,
    watchers: true,
    chatWatchers: true,
    workflowManagement: true,
    chatWorkflows: {
      planMode: true,
      planReview: true,
      atomicPlanApproval: true,
      deferredCapabilities: true,
      independentFork: true,
      interruptedTurnResume: true,
    },
    panelLayoutControls: false,
    itemGrouping: false,
    standaloneChatArchive: true,
    workspaceRemoval: 'delete',
    worktreeCreation: true,
    worktreeBranching: true,
    worktreeBaseBranch: true,
    worktreeMetadata: true,
    turnFeedback: true,
    sourceRepositoryStar: true,
    installUpdateEmails: true,
    artifactShareEmails: true,
    delegationStop: true,
    delegationTranscriptReads: true,
    delegationBlockReads: true,
    delegationLifetimeStatusReads: true,
    delegationLifetimeLimitExtension: true,
    primaryContentReads: true,
    delegationWorktreeDetails: true,
    delegationMessaging: true,
    nativeSubagentInterrupt: true,
    ledger: true,
    ledgerLiveAgentStates: true,
    ledgerFeed: true,
    ledgerLocal: true,
    referencePreviews: true,
    backgroundTaskStop: true,
    lifecycleJournalQuarantine: true,
    worktreeDiscard: true,
    worktreeRecovery: true,
    worktreeRecoveryResolution: true,
    worktreeRecoverySetAside: true,
    worktreeRecoveryReads: true,
    projectDeletionDiscard: true,
    costInsights: true,
    sessionBreakdown: true,
    providerQuotas: true,
    cloneJobs: true,
    subscriptionProviders: true,
    skillSuggestions: true,
    personalOrganizationUpgrade:
      organizationOperations.personalOrganizationUpgrade === true,
    organizationInvites: organizationOperations.organizationInvites === true,
    personalProjectConversion:
      organizationOperations.personalProjectConversion === true,
  };
}

function resolveSettingsBridge(): AccountOrganizationSettingsApi | null {
  if (typeof window === 'undefined') return null;
  const api: Partial<CanopyApi> | undefined = window.api;
  return api?.accountOrganizationSettings ?? null;
}

function resolveDesktopPlatform(): NodeJS.Platform {
  if (typeof window === 'undefined') return 'linux';
  return window.localPlatform ?? window.platform ?? 'linux';
}

const localFileRootOverrides = new Map<string, FileTreeRoot>();

export function registerLocalFileRootOverride(root: FileTreeRoot): () => void {
  localFileRootOverrides.set(root.repoId, root);
  return (): void => {
    if (localFileRootOverrides.get(root.repoId) === root) {
      localFileRootOverrides.delete(root.repoId);
    }
  };
}

function preloadTransport(): RemoteIpcTransport {
  if (typeof window === 'undefined' || !window.canopyClientTransport) {
    throw new Error('The renderer client transport is not available.');
  }
  return window.canopyClientTransport;
}

const desktopTransport: RemoteIpcTransport = {
  invoke: (channel, ...args) =>
    preloadTransport()
      .invoke(channel, ...args)
      .catch((error: unknown) => {
        attachRestoredIpcAppError(error, () => resolveIpcAppError(error));
        throw error;
      }),
  send: (channel, ...args) => {
    preloadTransport().send(channel, ...args);
  },
  on: (channel, listener) =>
    channel === REMOTE_IPC_CHANNELS.chatEvent
      ? subscribeToChatEvents((event) => listener(event))
      : preloadTransport().on(channel, listener),
};

function createDesktopMarketplaceSources(
  capabilities: CanopyCapabilities,
): MarketplaceSourcesClient | undefined {
  return capabilities.marketplaceSources === true &&
    typeof window !== 'undefined' &&
    window.plugins
    ? createIpcMarketplaceSourcesClient(window.plugins)
    : undefined;
}

function createHostedSettings(
  capabilities: CanopyCapabilities,
): AccountOrganizationSettingsClient | undefined {
  const settingsBridge = resolveSettingsBridge();
  if (capabilities.accountOrganizationSettings !== true || !settingsBridge) {
    return undefined;
  }
  const accountIds = createCanopyCloudAccountIdSource(() =>
    window.api.loadCanopyCloudAccount(),
  );
  return withOrganizationIssueTrackerRefresh(
    createDesktopSettingsClient(settingsBridge, accountIds.get, {
      onUnauthenticated: accountIds.invalidate,
    }),
  );
}

function createDesktopReviewApprovals(
  settings: AccountOrganizationSettingsClient,
): ReviewApprovalsClient {
  return {
    readiness: (input) =>
      settings.read('account.github.reviewApprovals.readiness', input),
    startLink: async () => {
      const [base, cloudAccount, hosted, routes, bootstrap] = await Promise.all(
        [
          window.api.getCanopyCloudBaseUrl(),
          window.api.loadCanopyCloudAccount(),
          import('@/components/settings/hosted/desktop-settings-host-context'),
          import('@canopy/protocol/settings/route-paths'),
          settings.read('settings.bootstrap', {}).catch((error: unknown) => {
            reportClientAppError(error);
            return null;
          }),
        ],
      );
      const webOrigin = base ? base.replace(/\/+$/, '') : '';
      if (webOrigin === '') throw new Error('No configured web origin');
      const path = routes.settingsRouteToPath({
        scope: 'account',
        page: bootstrap?.account.gitEnabled === true ? 'git' : 'integrations',
      });
      const opened = await hosted.openHostedSettingsExternalUrl(
        `${webOrigin}${path}`,
        {
          account: hosted.hostedSettingsAccountFrom(cloudAccount),
          webOrigin,
          location: null,
        },
      );
      if (!opened) throw new Error('Could not open the browser');
      return 'handoff';
    },
    resumeLink: () => Promise.resolve('none'),
    subscribeAccountChange: (listener) => {
      window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, listener);
      return (): void => {
        window.removeEventListener(
          CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
          listener,
        );
      };
    },
  };
}

function createDesktopCreditsHandoff(): CreditsHandoffClient {
  let accountIds: ReturnType<typeof createCanopyCloudAccountIdSource> | null =
    null;
  const currentAccountId = (): Promise<string | null> => {
    accountIds ??= createCanopyCloudAccountIdSource(() =>
      window.api.loadCanopyCloudAccount(),
    );
    return accountIds.get();
  };
  return {
    open: async (request): Promise<SettingsPaymentHandoffResult> => {
      const settingsBridge = resolveSettingsBridge();
      if (settingsBridge === null) return { ok: false, reason: 'unavailable' };
      const accountId = request.accountId ?? (await currentAccountId());
      if (accountId === null) return { ok: false, reason: 'unavailable' };
      try {
        return await settingsBridge.paymentHandoff({
          accountId,
          owner: request.owner,
          intent: request.intent,
        });
      } catch (error) {
        reportClientAppError(error);
        return { ok: false, reason: 'failed' };
      }
    },
    availability: async (
      request = {},
    ): Promise<SettingsPaymentHandoffAvailability> => {
      const settingsBridge = resolveSettingsBridge();
      if (settingsBridge === null) return { available: false };
      const accountId = request.accountId ?? (await currentAccountId());
      if (accountId === null) return { available: false };
      try {
        return await settingsBridge.paymentHandoffAvailability({ accountId });
      } catch (error) {
        reportClientAppError(error);
        return { available: false };
      }
    },
  };
}

const CONTRACT_MISMATCH_SOURCE = 'ipc_client.contract_mismatch';

function reportContractMismatch(error: Error): void {
  const { name, frames } = canopyErrorDiagnostic(error);
  reportClientAppError(
    createAppError('app.unexpected', {
      source: CONTRACT_MISMATCH_SOURCE,
      detail: { name, message: CONTRACT_MISMATCH_SOURCE },
    }),
    { frames },
  );
}

function createLazyWorkflowsPanelClient(): WorkflowsPanelClient {
  let adapter: Promise<WorkflowsPanelClient> | undefined;
  let loaded: WorkflowsPanelClient | undefined;
  const load = (): Promise<WorkflowsPanelClient> =>
    (adapter ??= import('./workflows-panel-client').then((module) => {
      loaded = module.createDesktopWorkflowsPanelClient();
      return loaded;
    }));
  return {
    subscribe: (scope, listener): (() => void) => {
      if (loaded !== undefined) return loaded.subscribe(scope, listener);
      let disposed = false;
      let release: (() => void) | undefined;
      void load().then((client) => {
        if (!disposed) release = client.subscribe(scope, listener);
      });
      return (): void => {
        disposed = true;
        release?.();
      };
    },
    dispatch: (scope, intent): void => {
      loaded?.dispatch(scope, intent);
    },
  };
}

class RecommendedConnectorsRequestError extends Error {
  constructor(
    readonly payload: { readonly kind: string; readonly message: string },
  ) {
    super(payload.message);
    this.name = 'RecommendedConnectorsRequestError';
  }
}

async function readRecommendationReply<T extends { readonly ok: true }>(
  request: () => Promise<T | RecommendedConnectorsIpcFailure>,
): Promise<T> {
  let changed = false;
  const markChanged = (event: Event): void => {
    if (mayChangeCanopyCloudIdentity(event)) changed = true;
  };
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, markChanged);
  try {
    const reply = await request();
    if (changed)
      throw new RecommendedConnectorsRequestError({
        kind: 'failed_precondition',
        message: 'The recommendation account changed.',
      });
    if (!reply.ok) throw new RecommendedConnectorsRequestError(reply.error);
    return reply;
  } finally {
    window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, markChanged);
  }
}

function createDesktopRecommendedConnectors(
  capabilities: CanopyCapabilities,
): RecommendedConnectorsClient | undefined {
  if (
    capabilities.recommendedConnectors !== true ||
    isLocalOnlyBuild() ||
    typeof window === 'undefined'
  )
    return undefined;
  const bridge = window.api?.recommendedConnectors;
  if (bridge === undefined) return undefined;
  let accountKey: string | undefined;
  const changeListeners = new Set<() => void>();
  let stopAuthChanges: (() => void) | undefined;
  const notifyChange = (): void => {
    for (const listener of [...changeListeners]) listener();
  };
  const onAccountEvent = (event: Event): void => {
    if (mayChangeCanopyCloudIdentity(event)) notifyChange();
  };
  return {
    accountSession: (): string | undefined => accountKey,
    onChange: (listener): (() => void) => {
      if (changeListeners.size === 0) {
        window.addEventListener(
          CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
          onAccountEvent,
        );
        window.addEventListener(
          CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT,
          notifyChange,
        );
        stopAuthChanges = window.mcpServers?.onAuthChanged?.(notifyChange);
      }
      changeListeners.add(listener);
      return (): void => {
        changeListeners.delete(listener);
        if (changeListeners.size > 0) return;
        window.removeEventListener(
          CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
          onAccountEvent,
        );
        window.removeEventListener(
          CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT,
          notifyChange,
        );
        stopAuthChanges?.();
        stopAuthChanges = undefined;
      };
    },
    peek: async (
      filter = {},
    ): ReturnType<RecommendedConnectorsClient['list']> =>
      (await readRecommendationReply(() => bridge.list(filter))).value,
    list: async (
      filter = {},
    ): ReturnType<RecommendedConnectorsClient['list']> => {
      const reply = await readRecommendationReply(() => bridge.list(filter));
      if (filter.projectId === undefined) accountKey = reply.accountKey;
      else if (accountKey !== undefined && reply.accountKey !== accountKey)
        throw new RecommendedConnectorsRequestError({
          kind: 'failed_precondition',
          message: 'The recommendation account changed.',
        });
      return reply.value;
    },
    dismiss: async (
      request,
    ): ReturnType<RecommendedConnectorsClient['dismiss']> => {
      const expectedAccountKey = accountKey;
      if (expectedAccountKey === undefined)
        throw new RecommendedConnectorsRequestError({
          kind: 'failed_precondition',
          message: 'Read recommendations before changing a dismissal.',
        });
      const reply = await readRecommendationReply(() =>
        bridge.dismiss({ ...request, accountKey: expectedAccountKey }),
      );
      notifyChange();
      return reply.value;
    },
    useHere: async (
      request,
    ): Promise<{
      readonly outcome:
        | 'added'
        | 'skipped'
        | 'unchanged'
        | 'excluded'
        | 'unresolved';
    }> => {
      const expectedAccountKey = accountKey;
      if (expectedAccountKey === undefined)
        throw new RecommendedConnectorsRequestError({
          kind: 'failed_precondition',
          message: 'Read recommendations before using an account here.',
        });
      const { projectId } = request.expectedOwner;
      if (projectId === undefined)
        throw new RecommendedConnectorsRequestError({
          kind: 'invalid_argument',
          message: 'Name the organization project to use the account in.',
        });
      const reply = await readRecommendationReply(() =>
        bridge.useHere({
          ...request,
          expectedOwner: {
            organizationId: request.expectedOwner.organizationId,
            projectId,
          },
          accountKey: expectedAccountKey,
        }),
      );
      notifyChange();
      return { outcome: reply.outcome };
    },
  };
}

function withCopilotRepairs(setup: HarnessSetupClient): HarnessSetupClient {
  if (
    typeof window === 'undefined' ||
    window.api?.remoteControl?.getContext().mode === 'remote'
  )
    return setup;
  const connection = window.api?.copilotConnection;
  if (!connection) return setup;
  return {
    ...setup,
    copilot: {
      ...setup.copilot,
      repairs: {
        check: (repair) => connection.repairCheck(repair),
        run: (repair) => connection.repair(repair),
      },
    },
  };
}

export function createDesktopCanopyClient(
  capabilities: CanopyCapabilities = createDesktopCapabilities(
    resolveDesktopPlatform(),
    {},
    { accountOrganizationSettings: resolveSettingsBridge() !== null },
  ),
): CanopyClient {
  const marketplaceSources = createDesktopMarketplaceSources(capabilities);
  const recommendedConnectors =
    createDesktopRecommendedConnectors(capabilities);
  const settings = createHostedSettings(capabilities);
  const reviewApprovals =
    settings === undefined ? undefined : createDesktopReviewApprovals(settings);
  const client = createIpcCanopyClient(desktopTransport, {
    capabilities: {
      ...capabilities,
      recommendedConnectors: recommendedConnectors !== undefined,
      ...(reviewApprovals === undefined
        ? {}
        : { reviewApprovalReadiness: true }),
    },
    openExternalUrl: (url) => {
      void window.api.browser.openExternal({ url });
    },
    workspaceContext: () => useWorkspaceContextStore.getState().state.context,
    standaloneChatActiveWork: () => {
      const state = useStandaloneChatStore.getState();
      return {
        chatProjectId: state.activeChatProjectId,
        workEntryId: state.activeWorkEntryId,
      };
    },
    isCoworkChatTarget,
    forkWorktreeState: async (request) => {
      const { forkOpenWorktreeState } =
        await import('@/lib/worktree-state-fork');
      await forkOpenWorktreeState(request);
    },
    resolveLocalFileRoot: (rootId) => localFileRootOverrides.get(rootId),
    scopedFiles: scopedFileOperationsFor,
    logError: (message, details) => {
      reportRendererConsoleError(message, details);
    },
    onContractMismatch: reportContractMismatch,
    toolFamilyFor: getRemoteControlChatToolFamily,
    chatEventsDecoded: true,
    observeTerminalOutput: (event, deliver) => {
      const startedAt = performance.now();
      deliver();
      recordTerminalOutputApplied(event.terminalId, event.seq, startedAt);
    },
    transcripts: ipcTranscriptReadClient,
    slackInterestTermsSupported: () => true,
    plans: {
      get: getTrackedPlan,
      update: updateTrackedPlan,
      delete: deleteTrackedPlan,
    },
    feedback: createDesktopFeedbackReportClient(),
    ...(marketplaceSources ? { marketplaceSources } : {}),
    ...(settings ? { settings } : {}),
  });
  return Object.assign(client, {
    archiveScheduleImpact: {
      supports: archiveImpactReadable,
      list: (target: ArchiveScheduleTarget) =>
        window.api.automations.listArchiveImpact(target),
      openWorkflow: (schedule: ArchiveScheduleImpact): void => {
        void import('@/lib/open-affected-workflow').then(
          ({ openAffectedWorkflow }) => openAffectedWorkflow(schedule),
        );
      },
      makeYours: makeArchiveSchedulesYours,
    },
    ...(client.harnessSetup === undefined
      ? {}
      : { harnessSetup: withCopilotRepairs(client.harnessSetup) }),
    ...(reviewApprovals ? { reviewApprovals } : {}),
    ...(recommendedConnectors === undefined ? {} : { recommendedConnectors }),
    ...(capabilities.mcpRemoval === true
      ? {
          mcpRemoval: {
            candidates: async () =>
              McpRemovalCandidatesResultSchema.parse(
                await window.mcpServers.removalCandidates(),
              ),
            inspect: async (request: InspectMcpRemovalRequest) =>
              InspectMcpRemovalResultSchema.parse(
                await window.mcpServers.inspectRemoval(request),
              ),
            force: async (request: ForceMcpRemovalRequest) =>
              ForceMcpRemovalWindowResultSchema.parse(
                await window.mcpServers.forceRemoval(request),
              ),
          },
        }
      : {}),
    ...(isLocalOnlyBuild() ||
    typeof window === 'undefined' ||
    window.api?.sharedArtifacts === undefined
      ? {}
      : { sharedArtifacts: createDesktopSharedArtifactsClient() }),
    workflowsPanel: createLazyWorkflowsPanelClient(),
    ...(capabilities.voiceFeatures === true &&
    typeof window !== 'undefined' &&
    window.api?.voice?.readAloud !== undefined &&
    window.api.voiceCall !== undefined
      ? desktopVoiceClients(window.api.voiceCall)
      : {}),
    bots: createDesktopBotsClient(),
    orchestratorSettingsDraft: createOrchestratorSettingsDraftClient(),
    creditsHandoff: createDesktopCreditsHandoff(),
    autoDeleteAttentionReceipts: {
      hasShown: (incidentId: string): boolean => {
        try {
          return (
            localStorage.getItem(
              `auto-delete-attention:desktop:${incidentId}`,
            ) === 'shown'
          );
        } catch (error) {
          reportClientAppError(error);
          return false;
        }
      },
      markShown: (incidentId: string): void => {
        try {
          localStorage.setItem(
            `auto-delete-attention:desktop:${incidentId}`,
            'shown',
          );
        } catch (error) {
          reportClientAppError(error);
        }
      },
    },
    capabilitiesFor: (localId: string): CanopyCapabilities =>
      isWebCoreScope(localId)
        ? cloudScopeCapabilities(client.capabilities, localId)
        : isPairedComputerId(localId)
          ? pairedScopeCapabilities(client.capabilities, localId)
          : client.capabilities,
    listWorkEntryAutoDelete: () =>
      window.api.workEntryAutoDelete?.list() ?? Promise.resolve([]),
    subscribeWorkEntryAutoDelete: (listener) =>
      window.api.workEntryAutoDelete?.onChanged(listener) ?? (() => undefined),
    disarmWorkEntryAutoDelete: (request) =>
      window.api.workEntryAutoDelete.disarm(request),
    resolveWorkEntryAutoDeleteBranch: async (request) => {
      try {
        await window.api.workEntryAutoDelete.resolveBranch(request);
      } catch (error) {
        throw Object.assign(new Error('Could not save the branch choice.'), {
          appError: toAppError(resolveClientAppError(error)),
        });
      }
    },
  } satisfies Pick<
    CanopyClient,
    | 'workflowsPanel'
    | 'voiceFeatures'
    | 'voiceMode'
    | 'bots'
    | 'creditsHandoff'
    | 'orchestratorSettingsDraft'
    | 'archiveScheduleImpact'
    | 'autoDeleteAttentionReceipts'
    | 'capabilitiesFor'
    | 'listWorkEntryAutoDelete'
    | 'subscribeWorkEntryAutoDelete'
    | 'disarmWorkEntryAutoDelete'
    | 'resolveWorkEntryAutoDeleteBranch'
  >);
}

function cloudScopeCapabilities(
  host: CanopyCapabilities,
  projectId: string,
): CanopyCapabilities {
  loadWebCoreServedOperations();
  return webCoreScopeCapabilities(host, {
    durableTerminals: cloudTerminalsEnabled(
      useFeatureFlagsStore.getState().isEnabled,
    ),
    costInsights: webCoreServesCost(),
    sessionBreakdown: webCoreServesSessionBreakdown(),
    taskFork: webCoreServesChatFork() && cloudProjectIsCowork(projectId),
    delegationTranscriptReads: webCoreServesDelegationPages(),
    delegationStop: webCoreServesDelegationStop(),
    cloudSubagentPanels: webCoreServesSubagentPanels(),
  });
}

function pairedScopeCapabilities(
  host: CanopyCapabilities,
  projectId: string,
): CanopyCapabilities {
  if (!isOneWindowEnabled()) return pairedComputerScopeCapabilities(host);
  const connection = usePairedComputerConnectionStore.getState();
  return pairedComputerScopeCapabilities(
    host,
    announcedPairedComputerScopeOptions(
      (capability) =>
        pairedComputerHasCapability(connection, projectId, capability) ||
        (capability === 'terminal' &&
          pairedComputerLastAnnounced(projectId, 'terminal')),
    ),
  );
}

function desktopVoiceClients(
  voiceCall: VoiceCallApi,
): Pick<CanopyClient, 'voiceFeatures' | 'voiceMode'> {
  let availabilityReads = 0;
  const voiceFeatures = createDesktopVoiceFeatures({
    api: window.api.voice,
    cloudSpeech: {
      api: {
        status: async () => {
          const read = (availabilityReads += 1);
          for (let attempt = 1; ; attempt += 1) {
            const reply = await window.canopyCore.invoke({
              kind: 'request',
              method: 'core.voice.speech.availability.get',
              params: {},
            });
            if (reply.ok)
              return VoiceSpeechAvailabilitySchema.parse(reply.value);
            if (
              reply.error.retry.kind !== 'same_request' ||
              attempt >= 12 ||
              read !== availabilityReads
            )
              throw new Error(reply.error.message);
            await new Promise((resolve) => setTimeout(resolve, 5_000));
          }
        },
      },
      loadCredits: () => window.api.loadNativeAiCreditsAvailability(),
      subscribe: (listener) => {
        const stopCredits =
          subscribeAiCreditsAvailabilityInvalidation(listener);
        window.addEventListener(
          CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT,
          listener,
        );
        return (): void => {
          stopCredits();
          window.removeEventListener(
            CANOPY_CLOUD_MAIN_PROCESS_ACCOUNT_CHANGED_EVENT,
            listener,
          );
        };
      },
    },
    voiceCall,
    loadPreferences: () => window.api.loadPreferences(),
    savePreferences: (patch) => window.api.savePreferences(patch),
    newSessionId: () => crypto.randomUUID(),
  });
  return {
    voiceFeatures,
    voiceMode: createDesktopVoiceModeClient(voiceFeatures, true),
  };
}

export const ipcCanopyClient: CanopyClient = createDesktopCanopyClient();

registerHostedSettingsCanopyClient(ipcCanopyClient);
