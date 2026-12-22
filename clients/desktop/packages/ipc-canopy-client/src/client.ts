/**
 * The portable `CanopyClient` over desktop IPC channels.
 *
 * Extracted from the desktop renderer adapter, which called the preload's
 * typed `window.api.*` methods. Every operation now names the channel and
 * arguments the preload method sent (`@canopy/protocol/remote-control`
 * `REMOTE_IPC_CHANNELS`), so the same adapter runs over the desktop preload,
 * a browser direct-control session or a hosted session. Renderer stores and
 * helpers became {@link IpcCanopyClientPorts}.
 *
 * Each query, command and domain event dispatches through an exhaustive,
 * typed handler table, which keeps the generic methods sound without casts.
 * `REMOTE_QUERY_CHANNELS` / `REMOTE_COMMAND_CHANNELS` / `REMOTE_EVENT_CHANNELS`
 * record every channel each handler may use, including its conditional
 * branches; the golden test holds the two together.
 *
 * Operations without a faithful channel mapping reject with
 * `UnsupportedOperationError` (see the parity map in
 * `docs/planning/2026-11-07-web-remote-control-direct/parity-map.md`).
 */
import {
  ArchiveScheduleImpactListSchema,
  type ArchiveScheduleImpact,
  type ArchiveScheduleTarget,
} from '@canopy/protocol/automations';
import {
  OrganizationOperationFailure,
  FileSaveConflictError,
  type CanopyCapabilities,
  type CanopyClient,
  type ChatTabSettings,
  type CommandMap,
  type CommandName,
  type DomainEventMap,
  type DomainEventName,
  type QueryMap,
  type QueryName,
  type ShellCommandName,
  type ShellQueryName,
  type SubscriptionFilter,
  type Unsubscribe,
} from '@canopy/app-core';
import type { MarketplaceSourcesClient } from '@canopy/app-core/client';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { TranscriptReadClient } from '@canopy/app-core';
import type { BotsClient, HarnessSetupClient } from '@canopy/app-core';
import { createChannelBotsClient } from './bots';
import { createChannelHarnessSetupClient } from './harness-setup';
import {
  extractIpcErrorMessage,
  extractIpcErrorName,
} from '@canopy/protocol/app-errors/ipc-rejection';
import {
  WorktreeRecoveryListResultSchema,
  WorktreeRecoveryResolveResultSchema,
  WorktreeRecoveryFinishResultSchema,
  WorktreeRecoverySetAsideResultSchema,
} from '@canopy/protocol/canopy-core/core/worktree/recovery';
import {
  CORE_SHARED_MULTI_REPO_INSTRUCTIONS,
  CORE_SHARED_MULTI_REPO_QUERIES,
} from '@canopy/protocol/canopy-core/core/workspace/shared-multi-repo';
import { WorkerFilesystemDirectoryListResultSchema } from '@canopy/protocol/canopy-core/worker/filesystem';
import {
  COWORK_HOME_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  hostWorktreeRowId,
  hostWorktreeRowName,
} from '@canopy/protocol/worktree-reference';
import type {
  ClaudeModSurfacePushEvent,
  ClaudeModSurfaceUpdate,
} from '@canopy/protocol/extension-ui';
import {
  parseArtifactShareEmailPreference,
  parseArtifactShareEmailPreferenceState,
  type ArtifactShareEmailPreference,
  type ArtifactShareEmailPreferenceState,
} from '@canopy/protocol/account-notifications';
import type { FeedbackReportClient } from '@canopy/protocol/feedback-report';
import {
  isOrgRepositoryOwnerLookup,
  type PreparedSharedMultiRepo,
  type SharedMultiRepoCreationStatus,
} from '@canopy/protocol/org-projects';
import { toPortableCloneJobs } from '@canopy/protocol/clone-jobs';
import { readRemoteControlProviderUsage } from '@canopy/protocol/remote-control/shell/provider-usage-reader';
import {
  normalizeOnboardingTipDismissals,
  parseOnboardingTipsState,
  type OnboardingTipDismissals,
  type OnboardingTipsState,
} from '@canopy/protocol/onboarding-tips';
import {
  OrganizationInviteResultSchema,
  OrganizationInviteStatusSchema,
  OrganizationOperationRefusalSchema,
  PersonalOrganizationPromotionOutcomeSchema,
  PersonalProjectListSchema,
  PersonalProjectOperationSchema,
} from '@canopy/protocol/organizations';
import { OrchestratorInstructionsConflictError } from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlAppAdvisorSettings,
  RemoteControlDirectoryListing,
  RemoteControlFileIndex,
  RemoteControlFileMutationResult,
  RemoteControlFilePreview,
  RemoteControlFileReadPayload,
  RemoteControlFileRoot,
} from '@canopy/protocol/remote-control/shell';
import {
  REMOTE_IPC_CHANNELS as C,
  type RemoteIpcChannel,
} from '@canopy/protocol/remote-control/channels';
import {
  WorktreeArchiveResultSchema,
  worktreeRemovalOutcome,
} from '@canopy/protocol/remote-control/shell/worktree-discard-schemas';
import {
  CHANNEL_UNAVAILABLE_CODE,
  PluginInstallRefreshNoticeSchema,
  isChannelUnavailableRejection,
  type RemoteIpcTransport,
} from '@canopy/protocol/remote-control';
import {
  isScriptActionsAddReceipt,
  isScriptActionsContext,
  isScriptActionsSnapshot,
  type ScriptActionsAddReceipt,
} from '@canopy/protocol/script-actions';
import {
  parseSuggestionsState,
  type SuggestionsState,
} from '@canopy/protocol/suggestions';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  createChannelClient,
  RemoteIpcMalformedReplyError,
  UnsupportedOperationError,
  type ChannelClient,
  type Decoder,
} from './channel-client';
import { readChatHistory } from './chat-history';
import { isDefaultBotTarget } from './orchestrator';
import { readChatVisual } from './chat-visual';
import { createChannelTranscriptReadClient } from './transcript-reads';
import { createChannelWorkflowRunClient } from './workflow-runs';
import { createChannelSlackInterestTermsClient } from './slack-interest-terms';
import { createChannelVoiceCallClient } from './voice-calls';
import { createChatEventSource, subscribeChatMessages } from './chat-messages';
import {
  subscribeGatewayTurnFailed,
  subscribeTransientRetry,
} from './chat-recovery';
import { createWorktreeActivityHandlers } from './worktree-activity';
import {
  anyPayload,
  anyReply,
  arrayReply,
  isNullableString,
  isOrgProjectCatalogSnapshot,
  isOrgProjectSetupProgress,
  isRecord,
  isString,
  isWorkspaceContextBroadcast,
  isWorkspaceContextState,
  nullableRecordReply,
  recordReply,
  recordWith,
  recordWithArray,
  reply,
  type CatalogSnapshot,
} from './decoders';
import { readFileDiff } from './file-diff';
import type { IpcCanopyClientPorts } from './ports';
import {
  isActivitySectionId,
  joinRootPath,
  languageForPath,
  rootRelativeSegments,
  toAgentModelConfig,
  toHookRunRequest,
  toRequestedRemoteControlPlanDetail,
  toScriptRunRequest,
  toUpdateTrackedPlanRequest,
  versionFrom,
} from './projections';
import {
  createShellCommandHandlers,
  isChannelUnavailable,
} from './shell-commands';
import { createTerminalHandlers } from './terminal';
import {
  createMarketplaceMutationCommands,
  createMarketplaceMutationQueries,
} from './marketplace-mutations';
import type {
  WireAddedWorkspace,
  WireChatCommandResult,
  WireCommitAndPushResponse,
  WireCreatedWorktree,
  WireFileContent,
  WireFileIndex,
  WireFileReference,
  WireFileSaved,
  WireFileTreeDirectory,
  WireFileTreeRoot,
  WireFileTreeRoots,
  WireIpcResult,
  WirePipelineData,
  WirePipelineInfo,
  WirePreferences,
  WireSettingsPatchResult,
  WireProjectsFile,
  WireSidebarItem,
  WireTrackedPlan,
  WireTurnFeedbackRated,
  WireWorktreeRepoEntry,
} from './wire';

type QueryHandlers = {
  [K in QueryName]: (
    args: QueryMap[K]['args'],
  ) => Promise<QueryMap[K]['result']>;
};
type CommandHandlers = {
  [K in CommandName]: (
    args: CommandMap[K]['args'],
  ) => Promise<CommandMap[K]['result']>;
};
type TerminalHandlers = ReturnType<typeof createTerminalHandlers>;
type SubscribeHandlers = {
  [K in DomainEventName]: (
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ) => Unsubscribe;
};

// A computer on an older release refuses the retention write from a browser
// (CAN-7438); updating it is the only fix. Matches the archived overview's
// copy for the same case (CAN-5986).
const ARCHIVE_RETENTION_HOST_OUTDATED =
  'Update the desktop app to change how long deleted items are kept.';
// A computer on an older release refuses the discard and journal channels
// from a browser (CAN-7443); updating it is the only fix.
const WORKTREE_DISCARD_HOST_OUTDATED =
  'Update the desktop app to discard this worktree.';
const PROJECT_DELETION_DISCARD_HOST_OUTDATED =
  'Update the desktop app to discard the worktrees that block this deletion.';
const LIFECYCLE_JOURNAL_HOST_OUTDATED =
  'Update the desktop app to review this record.';
// A computer on a CAN-7439 to CAN-7443 release lists its unfinished archives
// but refuses Resolve and Finish from a browser (CAN-7444); updating it is the
// only fix.
const WORKTREE_RECOVERY_HOST_OUTDATED =
  'Update the desktop app to resolve this archive.';
// A computer on an older release refuses the harness setup channels from a
// browser (gap 1 of CAN-6718); updating it is the only fix.
const HARNESS_SETUP_HOST_OUTDATED =
  'Update the desktop app on the paired computer to set up agents from here.';

/**
 * An older computer's refusal, reworded as the fix. It keeps the refusal's
 * `remote_channel_unavailable` code, so `isChannelUnavailable` still matches.
 * `hostOutdated` marks it as the adapter's own mapping (CAN-7444): the shared
 * UI trusts that nothing ran only for this error, never for every refusal
 * that carries the code.
 */
class HostOutdatedError extends Error {
  readonly code = CHANNEL_UNAVAILABLE_CODE;
  readonly hostOutdated = true;
}

/**
 * Runs `invoke`, reporting a refused channel as `message`; other errors pass.
 * With `channel`, Electron's code-less rejection of that channel's own invoke
 * matches too.
 */
async function onOutdatedHost<T>(
  message: string,
  invoke: () => Promise<T>,
  channel?: string,
): Promise<T> {
  try {
    return await invoke();
  } catch (error) {
    if (
      isChannelUnavailable(error) ||
      (channel !== undefined && isChannelUnavailableRejection(error, channel))
    )
      throw new HostOutdatedError(message);
    throw error;
  }
}

/**
 * Why a custom Bot's settings are refused: no computer serves them over
 * Remote Control yet (CAN-7400).
 */
const OTHER_BOT_SETTINGS_UNAVAILABLE =
  "This Bot's settings aren't available here. Change them on your computer.";

/** Why a client without the session port can't answer a secret form. */
const SECRET_REQUESTS_UNAVAILABLE =
  "Secrets can't be sent on this connection. Provide them on your computer.";

const SURFACE_UPDATE_KINDS: Readonly<
  Record<ClaudeModSurfaceUpdate['kind'], true>
> = {
  toast: true,
  status: true,
  log: true,
  panes: true,
  tree: true,
  scroll: true,
  focus: true,
  ended: true,
  'composer-request': true,
  'composer-withdraw': true,
  'composer-activity': true,
};

const isArtifactShareEmailPreferenceStateReply =
  reply<ArtifactShareEmailPreferenceState>(
    (value) => parseArtifactShareEmailPreferenceState(value) !== null,
  );

const isArtifactShareEmailPreferenceReply = reply<ArtifactShareEmailPreference>(
  (value) => parseArtifactShareEmailPreference(value) !== null,
);

/**
 * A Mod surface update from a desktop's main process, which validated its
 * trees before sending (`claude-mod-surface-bridge`): this desktop's own, or
 * a directly controlled computer's (CAN-7436), which withholds composer
 * requests and withdrawals from its controllers. Only the envelope and the
 * kind are checked here. Not the relayed-update parser: that one reads a CLI
 * tree, so it would strip an already validated tree's layout and controls.
 */
const isClaudeModSurfacePushEvent = reply<ClaudeModSurfacePushEvent>(
  (value) =>
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.chatId === 'string' &&
    isRecord(value.push) &&
    typeof value.push.kind === 'string' &&
    Object.prototype.hasOwnProperty.call(SURFACE_UPDATE_KINDS, value.push.kind),
);

const isProjectsFile = reply<WireProjectsFile>(
  (value) =>
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(
      (item: unknown) =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.type === 'string',
    ),
);
/** Each row's value, skipping rows `read` finds none on. */
function presentValues<T>(
  rows: readonly T[],
  read: (row: T) => string | undefined,
): string[] {
  return rows.flatMap((row) => {
    const value = read(row);
    return value === undefined ? [] : [value];
  });
}
const isFileTreeRoots = recordWithArray<WireFileTreeRoots>('roots');
const isFileTreeDirectory = recordWithArray<WireFileTreeDirectory>('entries');
/** The core operation behind `file-tree:directory` (CAN-8398 4b-1). */
const DIRECTORY_LIST = 'worker.filesystem.directory.list';
/** The host ends a forwarded directory read at 30 s, its Git ignore check included. */
const DIRECTORY_DEADLINE_MS = 30_000;
const isFileIndex = recordWithArray<WireFileIndex>('repos');
const isFileContent = reply<WireFileContent>(
  (value) =>
    isRecord(value) &&
    typeof value.kind === 'string' &&
    (value.kind !== 'text' || typeof value.content === 'string'),
);
const isFileSaved = recordWith<WireFileSaved>('sizeBytes', 'modifiedAtMs');
const isPreferences = recordReply<WirePreferences>();
const isAppAdvisorSettings = reply<RemoteControlAppAdvisorSettings | null>(
  (value) =>
    value === null ||
    (isRecord(value) &&
      typeof value.model === 'string' &&
      typeof value.instructions === 'string' &&
      Array.isArray(value.availableModels)),
);
const isSettingsPatchResult = recordWith<WireSettingsPatchResult>('ok');
const isChatCommandResult = recordWith<WireChatCommandResult>('outcome');
const isCreatedWorktree = recordWith<WireCreatedWorktree>('id');
const isCommitAndPush = reply<WireCommitAndPushResponse>(
  (value) =>
    isRecord(value) &&
    Array.isArray(value.failedRepos) &&
    Array.isArray(value.agentResolutionRepos),
);
function isIpcResult<T>(): Decoder<WireIpcResult<T>> {
  return recordWith<WireIpcResult<T>>('success');
}

/** The preload's `organizationReply` and the renderer's typed refusal, merged. */
function organizationReply<T>(
  schema: { parse(value: unknown): T },
  value: unknown,
): T {
  const refused = OrganizationOperationRefusalSchema.safeParse(value);
  if (refused.success) {
    throw new OrganizationOperationFailure(
      refused.data.error,
      refused.data.code,
      refused.data.status,
    );
  }
  return schema.parse(value);
}

/**
 * Shared review UI renders these messages and matches "Scan again", so
 * Electron's `Error invoking remote method …` wrapper must not reach it.
 */
async function unwrapIpcError<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw new Error(extractIpcErrorMessage(error));
  }
}

const noopUnsubscribe: Unsubscribe = (): void => {
  // Nothing to tear down: the default connection status never changes.
};

/** Script action replies carry `{ ok, value }` or a typed `{ ok: false, error }`. */
async function invokeScriptActions<T>(
  channels: ChannelClient,
  channel: RemoteIpcChannel,
  request: unknown,
  guard: (value: unknown) => value is T,
): Promise<T> {
  const raw = await channels.invoke(channel, anyReply<unknown>(), request);
  if (
    isRecord(raw) &&
    raw.ok === false &&
    isRecord(raw.error) &&
    typeof raw.error.code === 'string' &&
    typeof raw.error.message === 'string'
  ) {
    throw Object.assign(new Error(raw.error.message), {
      code: raw.error.code,
    });
  }
  if (!isRecord(raw) || raw.ok !== true || !guard(raw.value)) {
    throw new Error('Invalid script action response.');
  }
  return raw.value;
}

const isScriptActionsReceiptOrNull = (
  value: unknown,
): value is ScriptActionsAddReceipt | null =>
  value === null || isScriptActionsAddReceipt(value);

class PortableIpcCanopyClient implements CanopyClient {
  readonly capabilities: CanopyCapabilities;
  readonly transcripts?: TranscriptReadClient;
  readonly feedback?: FeedbackReportClient;
  readonly marketplaceSources?: MarketplaceSourcesClient;
  readonly settings?: AccountOrganizationSettingsClient;
  readonly sharedMultiRepo: NonNullable<CanopyClient['sharedMultiRepo']>;
  readonly harnessSetup?: HarnessSetupClient;
  /**
   * The computer's Bot registry and Bot archive (CAN-8299), when a host
   * gives the announcement ports. Each call reads the session's
   * announcement first; this sets no capability.
   */
  readonly bots?: BotsClient;
  /** The paired computer's archive schedule impact read, when announced. */
  readonly archiveScheduleImpact?: CanopyClient['archiveScheduleImpact'];
  /** The computer's chat workflow run read, when announced (CAN-9286). */
  readonly workflowRuns?: CanopyClient['workflowRuns'];
  /** An agent's Slack interest terms, when served (CAN-9847). */
  readonly slackInterestTerms?: CanopyClient['slackInterestTerms'];
  /** The computer's voice call signaling, when announced (CAN-8620). */
  readonly voiceCalls?: CanopyClient['voiceCalls'];
  /**
   * This computer's capabilities, with `chatDeliveryEditTokens` while its
   * open session checks a delivery editor's session (CAN-8815).
   */
  readonly capabilitiesFor?: (localId: string) => CanopyCapabilities;

  private readonly channels: ChannelClient;
  private readonly ports: IpcCanopyClientPorts;
  private readonly now: () => string;
  private readonly randomId: () => string;
  private readonly subscribeChatEvents: ReturnType<
    typeof createChatEventSource
  >;

  /**
   * Write-through cache of the last settings persisted per chat. The
   * `chat.getTabSettings` query carries only `chatId`, so the persisted
   * `ChatTabsFile` cannot be located from it; same-session reads come from
   * here and otherwise answer `null` ("nothing persisted yet").
   */
  private readonly sessionTabSettings = new Map<string, ChatTabSettings>();

  /**
   * Only during synchronous change delivery: store reloads consume the
   * host's already refreshed snapshot, while explicit refreshes still fetch.
   */
  private readonly orgProjectBroadcasts = new Map<string, CatalogSnapshot>();

  private readonly queryHandlers: QueryHandlers;
  private readonly commandHandlers: CommandHandlers;
  private readonly subscribeHandlers: SubscribeHandlers;

  constructor(transport: RemoteIpcTransport, ports: IpcCanopyClientPorts) {
    this.ports = ports;
    this.capabilities = ports.capabilities;
    this.channels = createChannelClient(transport, {
      ...(ports.authorizedChannels !== undefined
        ? { authorizedChannels: ports.authorizedChannels }
        : {}),
    });
    this.now = ports.now ?? ((): string => new Date().toISOString());
    this.randomId = ports.randomId ?? ((): string => crypto.randomUUID());
    this.subscribeChatEvents = createChatEventSource(this.channels, {
      ...(ports.requestChatEventOutputReset !== undefined
        ? { requestOutputReset: ports.requestChatEventOutputReset }
        : {}),
      ...(ports.chatEventsDecoded === true ? { decoded: true } : {}),
    });
    // A host port wins (the desktop reads through its local core). Without
    // one, a controller whose capabilities report delegate transcript reads
    // reads them over the narrow delegation channels (CAN-7432).
    if (ports.transcripts) this.transcripts = ports.transcripts;
    else if (ports.capabilities.delegationTranscriptReads === true)
      this.transcripts = createChannelTranscriptReadClient(
        this.channels,
        () => this.capabilities,
      );
    if (ports.feedback) this.feedback = ports.feedback;
    if (ports.marketplaceSources) {
      this.marketplaceSources = ports.marketplaceSources;
    }
    if (ports.settings) this.settings = ports.settings;
    const channels = this.channels;
    if (ports.botsSupport !== undefined)
      this.bots = createChannelBotsClient(channels, {
        botsSupport: ports.botsSupport,
        ...(ports.subscribeConnectionStatus !== undefined
          ? { subscribeConnectionStatus: ports.subscribeConnectionStatus }
          : {}),
        ...(ports.botsArchiveSupport !== undefined
          ? { botsArchiveSupport: ports.botsArchiveSupport }
          : {}),
        ...(ports.suggestedBotsSupported !== undefined
          ? { suggestedBotsSupported: ports.suggestedBotsSupported }
          : {}),
        ...(ports.botTriggersSupported !== undefined
          ? { botTriggersSupported: ports.botTriggersSupported }
          : {}),
        ...(ports.botSchedulesSupported !== undefined
          ? { botSchedulesSupported: ports.botSchedulesSupported }
          : {}),
        ...(ports.botWorkSupported !== undefined
          ? { botWorkSupported: ports.botWorkSupported }
          : {}),
      });
    const editTokensSupported = ports.deliveryEditTokensSupported;
    if (editTokensSupported !== undefined) {
      const tokened = { ...ports.capabilities, chatDeliveryEditTokens: true };
      this.capabilitiesFor = (): CanopyCapabilities =>
        editTokensSupported() ? tokened : ports.capabilities;
    }
    const archiveImpactSupported = ports.archiveScheduleImpactSupported;
    if (archiveImpactSupported !== undefined)
      this.archiveScheduleImpact = {
        supports: (): boolean => archiveImpactSupported(),
        list: async (
          target: ArchiveScheduleTarget,
        ): Promise<ArchiveScheduleImpact[]> =>
          ArchiveScheduleImpactListSchema.parse(
            await channels.invoke(
              C.automationsListArchiveImpact,
              anyReply<unknown>(),
              target,
            ),
          ),
      };
    if (ports.chatWorkflowRunsSupported !== undefined)
      this.workflowRuns = createChannelWorkflowRunClient(
        channels,
        ports.chatWorkflowRunsSupported,
        ports.chatWorkflowAgentTranscriptsSupported,
      );
    if (
      ports.capabilities.slackInterestTerms === true &&
      ports.slackInterestTermsSupported !== undefined
    )
      this.slackInterestTerms = createChannelSlackInterestTermsClient(
        channels,
        ports.slackInterestTermsSupported,
      );
    if (
      ports.capabilities.voiceCalls === true &&
      ports.voiceCallsSupported !== undefined
    )
      this.voiceCalls = createChannelVoiceCallClient(
        channels,
        ports.voiceCallsSupported,
      );
    // Only under the capability (gap 1 of CAN-6718): a host without it has
    // no harness setup rows to drive.
    if (ports.capabilities.harnessSetup === true)
      this.harnessSetup = createChannelHarnessSetupClient(
        channels,
        (channel, invoke) =>
          onOutdatedHost(HARNESS_SETUP_HOST_OUTDATED, invoke, channel),
      );
    this.sharedMultiRepo = {
      prepare: async (params): Promise<PreparedSharedMultiRepo> =>
        CORE_SHARED_MULTI_REPO_QUERIES[
          'core.workspace.sharedMultiRepo.prepare'
        ].result.parse(
          await channels.invoke(
            C.orgProjectsSharedMultiRepoPrepare,
            anyReply<unknown>(),
            params,
          ),
        ),
      create: async (params): Promise<SharedMultiRepoCreationStatus> =>
        CORE_SHARED_MULTI_REPO_INSTRUCTIONS[
          'core.workspace.sharedMultiRepo.create'
        ].result.parse(
          await channels.invoke(
            C.orgProjectsSharedMultiRepoCreate,
            anyReply<unknown>(),
            params,
          ),
        ),
      resume: async (creationKey): Promise<SharedMultiRepoCreationStatus> =>
        CORE_SHARED_MULTI_REPO_INSTRUCTIONS[
          'core.workspace.sharedMultiRepo.create'
        ].result.parse(
          await channels.invoke(
            C.orgProjectsSharedMultiRepoCreate,
            anyReply<unknown>(),
            { creationKey },
          ),
        ),
      getCreation: async (
        creationKey,
      ): Promise<SharedMultiRepoCreationStatus | null> =>
        CORE_SHARED_MULTI_REPO_QUERIES[
          'core.workspace.sharedMultiRepo.getCreation'
        ].result.parse(
          await channels.invoke(
            C.orgProjectsSharedMultiRepoGetCreation,
            anyReply<unknown>(),
            { creationKey },
          ),
        ),
      listCreations: async (): Promise<
        readonly SharedMultiRepoCreationStatus[]
      > =>
        CORE_SHARED_MULTI_REPO_QUERIES[
          'core.workspace.sharedMultiRepo.listCreations'
        ].result.parse(
          await channels.invoke(
            C.orgProjectsSharedMultiRepoListCreations,
            anyReply<unknown>(),
            { limit: 50 },
          ),
        ),
      catalog: (organizationId): Promise<CatalogSnapshot> =>
        channels.invoke(C.orgProjectsRefresh, isOrgProjectCatalogSnapshot, {
          context: { kind: 'organization', organizationId },
        }),
      cancelSetup: async (_organizationId, projectId): Promise<void> => {
        await channels.invokeVoid(C.orgProjectsSetupCancel, { projectId });
      },
    };
    const terminal = createTerminalHandlers(channels, {
      now: this.now,
      ...(ports.observeTerminalOutput !== undefined
        ? { observeOutput: ports.observeTerminalOutput }
        : {}),
    });
    const appAdvisorSurface =
      ports.appAdvisorTransport === undefined
        ? null
        : createChannelClient(ports.appAdvisorTransport, {
            ...(ports.authorizedChannels !== undefined
              ? { authorizedChannels: ports.authorizedChannels }
              : {}),
          });
    const activity = createWorktreeActivityHandlers(channels, this.now);
    const shell = createShellCommandHandlers({
      channels,
      appAdvisorSurface,
      randomId: this.randomId,
      now: this.now,
      activityChanged: activity.changed,
      ...(ports.uploadFile !== undefined
        ? { uploadFile: ports.uploadFile }
        : {}),
      ...(ports.plans !== undefined ? { plans: ports.plans } : {}),
      ...(ports.planApprovalRevisionSupported !== undefined
        ? { planApprovalRevisionSupported: ports.planApprovalRevisionSupported }
        : {}),
      ...(ports.botsSupport !== undefined
        ? { botsSupport: ports.botsSupport }
        : {}),
    });
    this.queryHandlers = {
      ...this.createQueryHandlers(terminal),
      ...shell.queries,
      'appAdvisor.chats': shell.orchestrator.query,
      'worktree.activity': activity.query,
      'chat.checkFailedTurnRetry': shell.recovery.checkFailedTurnRetry,
    };
    this.commandHandlers = {
      ...this.createCommandHandlers(terminal),
      ...shell.commands,
      'chat.attachments.upload': shell.uploadAttachment,
      'chat.resolvePlanExit': shell.recovery.resolvePlanExit,
      'chat.retryFailedTurn': shell.recovery.retryFailedTurn,
      // The computer's stored copy expires on its own.
      'chat.attachments.delete': (): Promise<void> => Promise.resolve(),
      'chat.secretRequest.settle': (
        args,
      ): Promise<CommandMap['chat.secretRequest.settle']['result']> => {
        const settle = ports.settleSecretRequest;
        if (settle === undefined)
          return Promise.reject(
            new UnsupportedOperationError(
              'chat.secretRequest.settle',
              SECRET_REQUESTS_UNAVAILABLE,
            ),
          );
        // Only the host's fields: the routing id stays here.
        return settle(
          args.action === 'provide'
            ? {
                action: 'provide',
                requestId: args.requestId,
                values: args.values,
                useHeld: args.useHeld,
              }
            : { action: 'decline', requestId: args.requestId },
        );
      },
    };
    this.subscribeHandlers = {
      ...this.createSubscribeHandlers(terminal),
      'appAdvisor.changed': (handler, filter): Unsubscribe =>
        shell.orchestrator.subscribe(handler, filter),
      'worktree.activityChanged': (handler, filter): Unsubscribe =>
        activity.subscribe(handler, filter),
      'chat.transientRetry': (handler, filter): Unsubscribe =>
        subscribeTransientRetry(
          this.subscribeChatEvents,
          this.now,
          handler,
          filter,
        ),
      'chat.gatewayTurnFailed': (handler, filter): Unsubscribe =>
        subscribeGatewayTurnFailed(
          this.subscribeChatEvents,
          this.now,
          handler,
          filter,
        ),
    };
  }

  openExternalUrl(url: string): void {
    this.ports.openExternalUrl(url);
  }

  private log(message: string, error: unknown): void {
    this.ports.logError?.(message, { error });
  }

  /** Hands a contract mismatch to the host; a failing hook is contained. */
  private contractMismatch(error: RemoteIpcMalformedReplyError): void {
    try {
      this.ports.onContractMismatch?.(error);
    } catch {
      // Observing a failure must not change the settled result.
    }
  }

  private loadProjects(): Promise<WireProjectsFile> {
    return this.channels.invoke(C.projectsLoad, isProjectsFile);
  }

  private async loadWorkspace(workspaceId: string): Promise<WireSidebarItem> {
    const file = await this.loadProjects();
    const item = file.items.find((candidate) => candidate.id === workspaceId);
    if (!item) {
      throw new Error(`Project ${workspaceId} not found.`);
    }
    return item;
  }

  private invalidateSessionSnapshot(): Promise<void> {
    return this.channels.invokeVoid(C.desktopSessionSnapshotInvalidate);
  }

  /**
   * Resolve the file root a payload targets: a host-local override first
   * (renderer-owned, read-only roots), then the host's catalog roots.
   */
  private async resolveFileRoot(
    projectId: string,
    worktreeId: string,
    rootId: string | undefined,
  ): Promise<{ root: WireFileTreeRoot; catalog: boolean }> {
    if (!rootId) {
      throw new Error('Either repoId or fileRootLocalId must be set.');
    }
    const override = this.ports.resolveLocalFileRoot?.(rootId);
    if (override) return { root: override, catalog: false };
    const { roots } = await this.channels.invoke(
      C.fileTreeRoots,
      isFileTreeRoots,
      { projectId, worktreeId },
    );
    const root = roots.find((candidate) => candidate.repoId === rootId);
    if (!root) {
      throw new Error(`Unknown file root "${rootId}" for this worktree.`);
    }
    return { root, catalog: true };
  }

  private async loadPreferences(): Promise<WirePreferences> {
    const preferences = await this.channels.invoke(
      C.preferencesLoad,
      isPreferences,
      undefined,
    );
    if (preferences.__error) {
      throw new Error('Preferences could not be loaded.');
    }
    return preferences;
  }

  /**
   * Tips or suggestions through their narrow read (CAN-7434). Only a client
   * served the full preferences falls back to `preferences:load`, and only
   * when the host refuses the narrow channel because it predates it; any
   * other failure, including a malformed reply, rejects unchanged.
   */
  private async loadNarrowPreference<T>(
    channel: RemoteIpcChannel,
    parse: (value: unknown) => T | null,
    olderHost: () => Promise<T>,
  ): Promise<T> {
    let reply: unknown;
    try {
      reply = await this.channels.invoke(channel, anyReply<unknown>());
    } catch (error) {
      if (
        this.capabilities.settingsScope === 'full' &&
        isChannelUnavailableRejection(error, channel)
      )
        return olderHost();
      throw error;
    }
    const state = parse(reply);
    if (state === null) throw new RemoteIpcMalformedReplyError(channel);
    return state;
  }

  /**
   * Stored tip dismissals, for an older host without the narrow read. A
   * failed preferences load rejects, so shared tips stay hidden instead of
   * reappearing; so does a host built before tips.
   */
  private async loadOnboardingTipDismissals(): Promise<OnboardingTipDismissals> {
    const preferences = await this.loadPreferences();
    if (!('onboardingTipsDismissed' in preferences)) {
      throw new Error('This host does not store onboarding tip dismissals.');
    }
    return normalizeOnboardingTipDismissals(
      preferences.onboardingTipsDismissed,
    );
  }

  /**
   * The master switch, dismissals and corner cap (CAN-4343), for an older
   * host without the narrow read.
   */
  private async loadSuggestionsState(): Promise<SuggestionsState> {
    const preferences = await this.loadPreferences();
    const state = parseSuggestionsState(preferences.suggestions);
    if (state === null) {
      throw new Error('This host does not store suggestion preferences.');
    }
    return state;
  }

  /** `file:read-content`, projected into the canonical preview. */
  private async readFilePreview(
    args: RemoteControlFileReadPayload,
  ): Promise<RemoteControlFilePreview> {
    const { root, catalog } = await this.resolveFileRoot(
      args.projectId,
      args.worktreeId,
      args.fileRootLocalId ?? args.repoId,
    );
    // A host that takes `file` alone (`features.rootRelativeFiles`) gets no
    // host path. The root's path still picks the separator: a Windows host
    // splits on '\', a POSIX one keeps it literal.
    const rootRelative =
      catalog && this.ports.rootRelativeFilesSupported?.() === true;
    const segments = rootRelativeSegments(args.relativePath, root.absolutePath);
    const response = await this.channels.invoke(
      C.fileReadContent,
      isFileContent,
      {
        // Kept for hosts that predate `file` (remote control); newer read `file`.
        ...((!rootRelative || segments.length === 0) && {
          absolutePath: joinRootPath(root.absolutePath, args.relativePath),
        }),
        workspaceTarget: {
          projectId: args.projectId,
          worktreeId: args.worktreeId,
        },
        ...(catalog &&
          segments.length > 0 && {
            file: { fileRootId: root.repoId, relativePath: segments.join('/') },
          }),
      },
    );
    if (response.kind === 'missing') {
      throw new Error(`File not found: ${args.relativePath}`);
    }
    if (response.kind === 'image' || response.kind === 'unsupported') {
      throw new Error('Binary files cannot be read.');
    }
    const canonical = response.canonical;
    if (canonical) {
      return {
        workspaceLocalId: args.projectId,
        worktreeLocalId: args.worktreeId,
        fileRootLocalId: canonical.fileRootId,
        path: args.relativePath,
        content: response.content,
        language: languageForPath(args.relativePath),
        size: canonical.sizeBytes,
        version: canonical.version,
        truncated: canonical.truncated,
        modifiedAt: canonical.modifiedAt,
      };
    }
    // A host without the canonical read: host-local roots, the sealed viewer,
    // or a remote-control host from before CAN-4099.
    return {
      workspaceLocalId: args.projectId,
      worktreeLocalId: args.worktreeId,
      fileRootLocalId: root.repoId,
      path: args.relativePath,
      content: response.content,
      language: languageForPath(args.relativePath),
      size: response.sizeBytes,
      version: versionFrom(response.sizeBytes, response.modifiedAtMs),
      truncated: response.truncated,
      modifiedAt: new Date(response.modifiedAtMs).toISOString(),
    };
  }

  private async listFileRoots(args: {
    projectId: string;
    worktreeId: string;
  }): Promise<RemoteControlFileRoot[]> {
    const { roots } = await this.channels.invoke(
      C.fileTreeRoots,
      isFileTreeRoots,
      { projectId: args.projectId, worktreeId: args.worktreeId },
    );
    return roots.map((root) => ({
      workspaceLocalId: args.projectId,
      worktreeLocalId: args.worktreeId,
      fileRootLocalId: root.repoId,
      label: root.repoName,
      absolutePath: root.absolutePath,
    }));
  }

  /**
   * A directory over `core.call` (CAN-8398 4b-1): a refusal rejects with the
   * computer's message and is never retried on the channel.
   */
  private async coreDirectory(
    core: NonNullable<IpcCanopyClientPorts['core']>,
    args: {
      projectId: string;
      worktreeId: string;
      repoId: string;
      relativeDir: string;
    },
  ): Promise<WireFileTreeDirectory> {
    const answer = await core.call(
      DIRECTORY_LIST,
      1,
      {
        scope: { workspaceId: args.projectId, worktreeId: args.worktreeId },
        fileRootId: args.repoId,
        relativePath: args.relativeDir,
      },
      { deadlineMs: DIRECTORY_DEADLINE_MS },
    );
    if (!answer.ok) throw new Error(answer.error.message);
    return WorkerFilesystemDirectoryListResultSchema.parse(answer.result);
  }

  private async listDirectory(args: {
    projectId: string;
    worktreeId: string;
    repoId: string;
    relativeDir: string;
  }): Promise<RemoteControlDirectoryListing> {
    const core = this.ports.core;
    const { entries } =
      core && (await core.lists(DIRECTORY_LIST, 1))
        ? await this.coreDirectory(core, args)
        : await this.channels.invoke(C.fileTreeDirectory, isFileTreeDirectory, {
            projectId: args.projectId,
            worktreeId: args.worktreeId,
            repoId: args.repoId,
            relativeDir: args.relativeDir,
          });
    return {
      workspaceLocalId: args.projectId,
      worktreeLocalId: args.worktreeId,
      fileRootLocalId: args.repoId,
      path: args.relativeDir,
      entries: entries.map((entry) => ({
        name: entry.name,
        path: entry.relativePath,
        type: entry.kind,
      })),
    };
  }

  /** `file-tree:mutate` with the store's re-read result shape. */
  private async mutateFile(
    args: {
      projectId: string;
      worktreeId: string;
      fileRootLocalId: string;
      relativePath: string;
    },
    mutation: (repoId: string) => Record<string, unknown>,
    result: (repoId: string) => RemoteControlFileMutationResult,
  ): Promise<RemoteControlFileMutationResult> {
    try {
      const { root } = await this.resolveFileRoot(
        args.projectId,
        args.worktreeId,
        args.fileRootLocalId,
      );
      await this.channels.invokeVoid(C.fileTreeMutate, {
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        ...mutation(root.repoId),
      });
      return result(root.repoId);
    } catch (error) {
      throw new Error(extractIpcErrorMessage(error));
    }
  }

  /**
   * The `(projectId, worktreeId)` a chat-tab-settings persist routes to.
   * Standalone (cowork) chats key their tabs file per Work Entry.
   */
  private chatTabsRouting(
    args: CommandMap['chat.persistTabSettings']['args'],
  ): {
    projectId: string;
    worktreeId: string;
  } {
    const projectId = args.workspaceLocalId;
    if (!projectId) {
      throw new Error(
        'chat.persistTabSettings requires workspaceLocalId to route to the chat tabs file on desktop.',
      );
    }
    let worktreeId = args.worktreeLocalId;
    if (args.scope === 'standalone' && !worktreeId) {
      // Callers should carry a Work Entry id; without one, fall back to the
      // active entry for this workspace, then to the LEGACY-only home id.
      const active = this.ports.standaloneChatActiveWork?.();
      worktreeId =
        active?.chatProjectId === projectId && active.workEntryId !== null
          ? active.workEntryId
          : COWORK_HOME_WORKTREE_ID;
    }
    if (!worktreeId) {
      throw new Error(
        'chat.persistTabSettings requires worktreeLocalId for worktree-scoped chats on desktop.',
      );
    }
    return { projectId, worktreeId };
  }

  /** `chat:command`, requiring an applied (or already applied) outcome. */
  private async chatCommand(
    request: Record<string, unknown>,
    refusal: string,
  ): Promise<void> {
    const result = await this.channels.invoke(
      C.chatCommand,
      isChatCommandResult,
      request,
    );
    if (result.outcome !== 'applied' && result.outcome !== 'already_applied') {
      throw new Error(result.reason ?? refusal);
    }
  }

  private createQueryHandlers(
    terminal: TerminalHandlers,
  ): Omit<
    QueryHandlers,
    | ShellQueryName
    | 'appAdvisor.chats'
    | 'worktree.activity'
    | 'chat.checkFailedTurnRetry'
  > {
    const channels = this.channels;
    return {
      // Cloud chats only (CAN-6111); a computer's composer lists its own rows.
      'catalog.invocables.list': (): Promise<never> =>
        Promise.reject(
          new UnsupportedOperationError(
            'catalog.invocables.list',
            'The slash inventory catalog is served for cloud chats only.',
          ),
        ),
      'worktree.baseBranches': (args) =>
        channels.invoke(
          C.homeListBranchTargets,
          recordReply<QueryMap['worktree.baseBranches']['result']>(),
          args,
        ),
      'delegation.lifetimeStatus': (args) =>
        channels.invoke(
          C.managedDelegationLifetimeStatus,
          recordReply<QueryMap['delegation.lifetimeStatus']['result']>(),
          args,
        ),
      // Script action replies keep typed error codes, so no unwrapIpcError.
      'scriptActions.list': (args) =>
        invokeScriptActions(
          channels,
          C.scriptActionsList,
          args,
          isScriptActionsSnapshot,
        ),
      'scriptActions.receipt': (args) =>
        invokeScriptActions(
          channels,
          C.scriptActionsReceipt,
          args,
          isScriptActionsReceiptOrNull,
        ),
      'repoRules.scan': (args) =>
        unwrapIpcError(
          channels.invoke(
            C.repoRulesScan,
            recordReply<QueryMap['repoRules.scan']['result']>(),
            args,
          ),
        ),
      'repoRules.status': (args) =>
        unwrapIpcError(
          channels.invoke(
            C.repoRulesStatus,
            recordReply<QueryMap['repoRules.status']['result']>(),
            args,
          ),
        ),
      'repoRules.check': (args) =>
        unwrapIpcError(
          channels.invoke(
            C.repoRulesCheck,
            recordReply<QueryMap['repoRules.check']['result']>(),
            args,
          ),
        ),
      'repoRules.preview': (args) =>
        unwrapIpcError(
          channels.invoke(
            C.repoRulesPreview,
            recordReply<QueryMap['repoRules.preview']['result']>(),
            args,
          ),
        ),
      'editorSetup.presence': (args) =>
        unwrapIpcError(
          channels.invoke(
            C.editorSetupPresence,
            recordReply<QueryMap['editorSetup.presence']['result']>(),
            args,
          ),
        ),
      'organization.inviteStatus': async (args) =>
        organizationReply(
          OrganizationInviteStatusSchema,
          await channels.invoke(
            C.personalOrganizationUpgradeInviteStatus,
            anyReply<unknown>(),
            args,
          ),
        ),
      ...terminal.queries,
      // CAN-7433: the host's clone jobs, without remote URLs or host paths.
      'cloneJobs.list': () => readCloneJobs(channels),
      // CAN-7442: installed-item status, parsed strictly.
      ...createMarketplaceMutationQueries(channels),
      // CAN-7433: no argument; `workspaceLocalId` only picks the host.
      'providerUsage.get': async () =>
        readProviderUsage(
          C.providerUsageLoad,
          await channels.invoke(C.providerUsageLoad, anyReply<unknown>()),
        ),
      // CAN-7433: exactly `{ remoteUrl }`, the only form a browser may send.
      'orgProjects.findRepositoryOwner': ({ remoteUrl }) =>
        channels.invoke(
          C.orgProjectsFindRepositoryOwner,
          isOrgRepositoryOwnerLookup,
          { remoteUrl },
        ),
      // Organization projects (CAN-2955): the host-owned catalog per context.
      'orgProjects.catalog': (args) => {
        const broadcast = this.orgProjectBroadcasts.get(
          serializeWorkspaceContext(args.context),
        );
        if (broadcast) return Promise.resolve(broadcast);
        return args.refresh === true
          ? channels.invoke(C.orgProjectsRefresh, isOrgProjectCatalogSnapshot, {
              context: args.context,
              force: true,
              ...(args.repositories === true ? { repositories: true } : {}),
            })
          : channels.invoke(C.orgProjectsList, isOrgProjectCatalogSnapshot, {
              context: args.context,
            });
      },
      'workspaceContext.get': () =>
        channels.invoke(C.workspaceContextGet, isWorkspaceContextState),
      'personalOrganization.projects': async () =>
        PersonalProjectListSchema.parse(
          await channels.invoke(
            C.personalOrganizationUpgradeList,
            anyReply<unknown>(),
          ),
        ),
      'personalOrganization.operationStatus': async (args) =>
        PersonalProjectOperationSchema.nullable().parse(
          await channels.invoke(
            C.personalOrganizationUpgradeStatus,
            anyReply<unknown>(),
            args,
          ),
        ),
      'referencePreview.linearScope': () =>
        channels.invoke(
          C.referencePreviewLinearScope,
          anyReply<QueryMap['referencePreview.linearScope']['result']>(),
        ),
      'referencePreview.linearIssue': (args) =>
        channels.invoke(
          C.referencePreviewLinearIssue,
          anyReply<QueryMap['referencePreview.linearIssue']['result']>(),
          args,
        ),
      'referencePreview.linearTeams': () =>
        channels.invoke(
          C.referencePreviewLinearTeams,
          anyReply<QueryMap['referencePreview.linearTeams']['result']>(),
        ),
      'referencePreview.githubScope': () =>
        channels.invoke(
          C.referencePreviewGitHubScope,
          anyReply<QueryMap['referencePreview.githubScope']['result']>(),
        ),
      'referencePreview.githubOrigin': (args) =>
        channels.invoke(
          C.referencePreviewGitHubOrigin,
          anyReply<QueryMap['referencePreview.githubOrigin']['result']>(),
          args,
        ),
      'referencePreview.github': (args) =>
        channels.invoke(
          C.referencePreviewGitHub,
          anyReply<QueryMap['referencePreview.github']['result']>(),
          args,
        ),
      'session.snapshot': (args) =>
        channels.invoke(
          C.desktopSessionSnapshot,
          recordReply<QueryMap['session.snapshot']['result']>(),
          args,
        ),
      'file.read': (args) =>
        this.ports.scopedFiles?.(args.worktreeId)?.['file.read'](args) ??
        this.readFilePreview(args),
      // A projection over `worker.filesystem.link.resolve` in transcript mode
      // (CAN-5038). An older host answers `null`.
      'file.resolveLink': async (args) => {
        const scoped = this.ports.scopedFiles?.(args.worktreeId);
        if (scoped) return scoped['file.resolveLink'](args);
        const resolved = await channels.invoke(
          C.fileReferenceResolve,
          nullableRecordReply<WireFileReference>(),
          {
            projectId: args.projectId,
            worktreeId: args.worktreeId,
            baseFilePath: '',
            href: args.href,
            mode: 'transcript',
          },
        );
        const canonical = resolved?.canonical;
        return canonical?.kind === 'file' &&
          typeof canonical.fileRootId === 'string' &&
          typeof canonical.relativePath === 'string'
          ? {
              fileRootLocalId: canonical.fileRootId,
              relativePath: canonical.relativePath,
            }
          : null;
      },
      'diff.read': (args) => readFileDiff(channels, args),
      'file.roots': (args) =>
        this.ports.scopedFiles?.(args.worktreeId)?.['file.roots'](args) ??
        this.listFileRoots({
          projectId: args.projectId,
          worktreeId: args.worktreeId,
        }),
      'file.index': async (args): Promise<RemoteControlFileIndex> => {
        try {
          const index = await channels.invoke(C.fileIndexGet, isFileIndex, {
            projectId: args.projectId,
            worktreeId: args.worktreeId,
            purpose: 'file-explorer',
          });
          const repo = index.repos.find(
            (candidate): boolean => candidate.repoId === args.fileRootLocalId,
          );
          const needle = (args.q ?? '').toLowerCase();
          const matched = (repo?.files ?? []).filter((file): boolean =>
            file.relativePath.toLowerCase().includes(needle),
          );
          const limit = Math.max(0, Math.min(args.limit ?? 25_000, 25_000));
          return {
            fileRootLocalId: args.fileRootLocalId,
            paths: matched
              .slice(0, limit)
              .map((file): string => file.relativePath),
            truncated: repo?.truncated === true || matched.length > limit,
          };
        } catch (error) {
          throw new Error(extractIpcErrorMessage(error));
        }
      },
      'file.directory': (args) =>
        this.listDirectory({
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          repoId: args.repoId,
          relativeDir: args.relativeDir,
        }),
      'chat.history': (args) =>
        readChatHistory(channels, args, this.ports.toolFamilyFor),
      'chat.readVisual': (args) => readChatVisual(channels, args),
      'plan.get': async (args) => {
        const request = {
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          planId: args.planId,
        };
        const plan = this.ports.plans
          ? await this.ports.plans.get(request)
          : await channels.invoke(
              C.trackedPlansGet,
              nullableRecordReply<WireTrackedPlan>(),
              request,
            );
        const detail = plan
          ? toRequestedRemoteControlPlanDetail(plan, args.revisionNumber)
          : null;
        if (!detail) {
          throw new Error('Plan not found.');
        }
        return detail;
      },
      'chat.getTabSettings': (args) =>
        Promise.resolve(this.sessionTabSettings.get(args.chatId) ?? null),
      'workspace.claudeMd.get': (args) =>
        channels.invoke(C.workspaceLoadClaudeMd, isNullableString, {
          workspaceId: args.workspaceId,
        }),
      'workspace.scripts.get': (args) =>
        channels.invoke(
          C.workspaceReadScripts,
          anyReply<QueryMap['workspace.scripts.get']['result']>(),
          { workspaceId: args.workspaceId },
        ),
      // The settings Portal's Orchestrator settings get serves; the desktop
      // edits them in its own modal. Only the default Bot's: the channel
      // takes no Bot, so a custom Bot's read would answer the Orchestrator's
      // (CAN-7400).
      'appAdvisor.settings.get': (args) =>
        isDefaultBotTarget(args.botId)
          ? channels.invoke(C.appAdvisorSettingsView, isAppAdvisorSettings)
          : Promise.reject(
              new UnsupportedOperationError(
                'appAdvisor.settings.get',
                OTHER_BOT_SETTINGS_UNAVAILABLE,
              ),
            ),
      // Turn-level ratings (CAN-1521). The host merges server rows with
      // pending outbox entries and resolves.
      'turnFeedback.list': (args) =>
        channels.invoke(
          C.turnFeedbackList,
          anyReply<QueryMap['turnFeedback.list']['result']>(),
          { clientChatId: args.clientChatId },
        ),
      // Rejects when there is no real value, so the row shows a locked state.
      'account.installUpdateEmails.get': () =>
        channels.invoke(
          C.settingsLoadInstallUpdateEmailPreference,
          anyReply<QueryMap['account.installUpdateEmails.get']['result']>(),
        ),
      // Resolves `{ available: false }` when the setting does not exist for
      // the account; rejects on any other failure or a malformed reply.
      'account.artifactShareEmails.get': () =>
        channels.invoke(
          C.settingsLoadArtifactShareEmailPreference,
          isArtifactShareEmailPreferenceStateReply,
        ),
      'onboardingTips.get': () =>
        this.loadNarrowPreference(
          C.preferencesLoadOnboardingTips,
          parseOnboardingTipsState,
          async (): Promise<OnboardingTipsState> => ({
            dismissed: await this.loadOnboardingTipDismissals(),
          }),
        ),
      'claudeMods.get': (args) =>
        channels.invoke(
          C.claudeModsGet,
          recordReply<QueryMap['claudeMods.get']['result']>(),
          args,
        ),
      'suggestions.get': () =>
        this.loadNarrowPreference(
          C.preferencesLoadSuggestions,
          parseSuggestionsState,
          () => this.loadSuggestionsState(),
        ),
    };
  }

  private createCommandHandlers(
    terminal: TerminalHandlers,
  ): Omit<
    CommandHandlers,
    | ShellCommandName
    | 'chat.attachments.upload'
    | 'chat.attachments.delete'
    | 'chat.resolvePlanExit'
    | 'chat.retryFailedTurn'
    | 'chat.secretRequest.settle'
  > {
    const channels = this.channels;
    return {
      'delegation.extendLifetimeLimit': (args) =>
        channels.invoke(
          C.managedDelegationExtendLifetimeLimit,
          recordReply<CommandMap['delegation.extendLifetimeLimit']['result']>(),
          args,
        ),
      // A probing registry read: the host checks every provider, then pushes
      // the fresh catalogs and provider availability itself. `recheck` marks
      // it as Check again, which also re-reads the provider setup facts; an
      // older host ignores it.
      'models.refresh': async () => {
        await channels.invoke(C.modelRegistryGet, anyReply<unknown>(), {
          probe: true,
          recheck: true,
        });
      },
      // CAN-7433: exactly `{ provider }`; answers the fresh projection.
      'providerUsage.refresh': async ({ provider }) =>
        readProviderUsage(
          C.providerUsageRefresh,
          await channels.invoke(C.providerUsageRefresh, anyReply<unknown>(), {
            provider,
          }),
        ),
      'cloneJobs.cancel': ({ jobId }) =>
        channels.invokeVoid(C.cloneJobsCancel, jobId),
      'cloneJobs.dismiss': ({ jobId }) =>
        channels.invokeVoid(C.cloneJobsDismiss, jobId),
      // CAN-7442: installed-item changes and plugin installs with no URL.
      ...createMarketplaceMutationCommands(channels),
      'repoRules.apply': (args) =>
        unwrapIpcError(
          channels.invoke(
            C.repoRulesApply,
            recordReply<CommandMap['repoRules.apply']['result']>(),
            args,
          ),
        ),
      'scriptActions.rescan': (args) =>
        invokeScriptActions(
          channels,
          C.scriptActionsRescan,
          args,
          isScriptActionsSnapshot,
        ),
      'scriptActions.review': (args) =>
        invokeScriptActions(
          channels,
          C.scriptActionsReview,
          args,
          isScriptActionsSnapshot,
        ),
      'scriptActions.setShortcut': (args) =>
        invokeScriptActions(
          channels,
          C.scriptActionsSetShortcut,
          args,
          isScriptActionsSnapshot,
        ),
      'scriptActions.setPinned': (args) =>
        invokeScriptActions(
          channels,
          C.scriptActionsSetPinned,
          args,
          isScriptActionsSnapshot,
        ),
      'scriptActions.enableShellAliasScan': (args) =>
        invokeScriptActions(
          channels,
          C.scriptActionsEnableShellAliasScan,
          args,
          isScriptActionsSnapshot,
        ),
      'sidebar.itemGroups.create': (args) =>
        channels.invoke(
          C.sidebarItemGroupsCreate,
          anyReply<CommandMap['sidebar.itemGroups.create']['result']>(),
          args,
        ),
      'sidebar.itemGroups.update': (args) =>
        channels.invoke(
          C.sidebarItemGroupsUpdate,
          anyReply<CommandMap['sidebar.itemGroups.update']['result']>(),
          args,
        ),
      'sidebar.itemGroups.ungroup': (args) =>
        channels.invoke(
          C.sidebarItemGroupsUngroup,
          anyReply<CommandMap['sidebar.itemGroups.ungroup']['result']>(),
          args,
        ),
      'sidebar.itemGroups.moveItem': (args) =>
        channels.invoke(
          C.sidebarItemGroupsMoveItem,
          anyReply<CommandMap['sidebar.itemGroups.moveItem']['result']>(),
          args,
        ),
      'sidebar.itemGroups.moveGroup': (args) =>
        channels.invoke(
          C.sidebarItemGroupsMoveGroup,
          anyReply<CommandMap['sidebar.itemGroups.moveGroup']['result']>(),
          args,
        ),
      ...terminal.commands,
      'orgProjects.setPreference': async (args) => {
        // The preference belongs to the context the row was listed in: the
        // context this window is looking at.
        await channels.invoke(
          C.orgProjectsSetPreference,
          isOrgProjectCatalogSnapshot,
          {
            context: this.ports.workspaceContext?.() ?? { kind: 'personal' },
            projectId: args.projectId,
            preference: args.preference,
          },
        );
      },
      'orgProjects.setupStart': async ({ projectId, destinationRoot }) => {
        const result = await channels.invoke(
          C.orgProjectsSetupStart,
          anyReply<unknown>(),
          { projectId, destinationRoot },
        );
        if (!isOrgProjectSetupProgress(result)) {
          throw new Error('Malformed organization project setup reply');
        }
        return result;
      },
      'orgProjects.setupCancel': (args) =>
        channels.invoke(
          C.orgProjectsSetupCancel,
          anyReply<CommandMap['orgProjects.setupCancel']['result']>(),
          args,
        ),
      'personalOrganization.upgrade': async (args) =>
        organizationReply(
          PersonalOrganizationPromotionOutcomeSchema,
          await channels.invoke(
            C.personalOrganizationUpgradePromote,
            anyReply<unknown>(),
            args,
          ),
        ),
      'personalOrganization.convertProjects': async (args) =>
        PersonalProjectOperationSchema.parse(
          await channels.invoke(
            C.personalOrganizationUpgradeConvert,
            anyReply<unknown>(),
            args,
          ),
        ),
      'organization.invite': async (args) =>
        organizationReply(
          OrganizationInviteResultSchema,
          await channels.invoke(
            C.personalOrganizationUpgradeInvite,
            anyReply<unknown>(),
            { organizationId: args.organizationId, invite: args.invite },
          ),
        ),
      'workspaceContext.set': (args) =>
        channels.invoke(C.workspaceContextSet, isWorkspaceContextState, {
          context: args.context,
          expectedRevision: args.expectedRevision,
        }),
      // The local desktop has no relayed portal session to end.
      'session.end': () => Promise.resolve(),
      // One scoped, revisioned command; the adapter never merges snapshots.
      'chat.persistTabSettings': async (args) => {
        const { projectId, worktreeId } = this.chatTabsRouting(args);
        const result = await channels.invoke(
          C.chatCommand,
          isChatCommandResult,
          {
            schemaVersion: 1,
            commandId: `renderer-chat-settings-${args.chatId}-${this.randomId()}`,
            projectId,
            worktreeId,
            command: {
              type: 'chat.patch_tab_settings',
              tabId: args.chatId,
              patch: {
                planMode: args.settings.planMode,
                proposalMode: args.settings.proposalMode,
                modelConfig: {
                  thinkingLevel: args.settings.thinkingLevel,
                },
                // The store never holds the host's waiting plan, so sending
                // its absence would clear that plan (CAN-8981).
                ...(args.settings.pendingPlanExit
                  ? { pendingPlanExit: args.settings.pendingPlanExit }
                  : {}),
              },
            },
          },
        );
        if (
          result.outcome !== 'applied' &&
          result.outcome !== 'already_applied'
        ) {
          throw new Error(
            result.reason ??
              `chat.persistTabSettings was not applied (${result.outcome}).`,
          );
        }
        this.sessionTabSettings.set(args.chatId, args.settings);
      },
      'chat.queue.cancel': async (args) => {
        await channels.invokeVoid(C.chatQueueCancel, args);
      },
      'chat.queue.edit': async (args) => {
        await channels.invokeVoid(C.chatQueueEdit, args);
      },
      'chat.queue.force': async (args) => {
        await channels.invokeVoid(C.chatQueueForce, args);
      },
      'chat.queue.move': (args) =>
        this.chatCommand(
          {
            schemaVersion: 1,
            commandId: this.randomId(),
            projectId: args.projectId,
            worktreeId: args.worktreeId,
            command: {
              type: 'chat.move_queued_message',
              chatId: args.chatId,
              queuedMessageId: args.entryId,
              beforeQueuedMessageId: args.beforeEntryId,
            },
          },
          'Reordering could not be confirmed',
        ),
      'chat.queue.steer': (args) =>
        this.chatCommand(
          {
            schemaVersion: 1,
            commandId: this.randomId(),
            projectId: args.projectId,
            worktreeId: args.worktreeId,
            command: {
              type: 'chat.steer_queued_message',
              chatId: args.chatId,
              queuedMessageId: args.entryId,
            },
          },
          'Steering could not be confirmed',
        ),
      'chat.inputDelivery': (args) =>
        this.chatCommand(
          {
            schemaVersion: 1,
            commandId: this.randomId(),
            projectId: args.projectId,
            worktreeId: args.worktreeId,
            command: {
              type: 'chat.input_delivery_action',
              chatId: args.chatId,
              rowId: args.rowId,
              rowRevision: args.rowRevision,
              action: args.action,
              ...(args.text !== undefined ? { text: args.text } : {}),
              ...(args.editToken !== undefined
                ? { editToken: args.editToken }
                : {}),
            },
          },
          'The message action could not be confirmed',
        ),
      'chat.queue.set_edit_lock': async (args) => {
        await channels.invokeVoid(C.chatQueueSetEditLock, args);
      },
      'file.create': (args) =>
        this.mutateFile(
          args,
          (repoId) => ({
            operation: 'create-file',
            target: { repoId, relativePath: args.relativePath },
          }),
          (repoId) => ({
            fileRootLocalId: repoId,
            path: args.relativePath,
            kind: 'create',
          }),
        ),
      'file.mkdir': (args) =>
        this.mutateFile(
          args,
          (repoId) => ({
            operation: 'create-directory',
            target: { repoId, relativePath: args.relativePath },
          }),
          (repoId) => ({
            fileRootLocalId: repoId,
            path: args.relativePath,
            kind: 'mkdir',
          }),
        ),
      'file.rename': (args) =>
        this.mutateFile(
          args,
          (repoId) => ({
            operation: 'move',
            source: { repoId, relativePath: args.relativePath },
            target: { repoId, relativePath: args.toRelativePath },
            conflict: 'error',
          }),
          (repoId) => ({
            fileRootLocalId: repoId,
            path: args.toRelativePath,
            kind: 'rename',
            fromPath: args.relativePath,
          }),
        ),
      'file.delete': (args) =>
        this.mutateFile(
          args,
          (repoId) => ({
            operation: 'delete',
            target: { repoId, relativePath: args.relativePath },
            useTrash: true,
          }),
          (repoId) => ({
            fileRootLocalId: repoId,
            path: args.relativePath,
            kind: 'delete',
          }),
        ),
      // Write through `file:save-content` (which owns containment and
      // conflict checks) and shape the stat into the re-read preview.
      'file.save': async (args) => {
        const scoped = this.ports.scopedFiles?.(args.worktreeId);
        if (scoped) return scoped['file.save'](args);
        const { root } = await this.resolveFileRoot(
          args.projectId,
          args.worktreeId,
          args.fileRootLocalId ?? args.repoId,
        );
        const absolutePath = joinRootPath(root.absolutePath, args.relativePath);
        let response: WireFileSaved;
        try {
          response = await channels.invoke(C.fileSaveContent, isFileSaved, {
            projectId: args.projectId,
            worktreeId: args.worktreeId,
            absolutePath,
            content: args.content,
            ...(args.expectedModifiedAtMs !== undefined
              ? { expectedModifiedAtMs: args.expectedModifiedAtMs }
              : {}),
          });
        } catch (error) {
          // Restore the typed stale-version refusal so the store can
          // recover; keep transport details out of every other error.
          if (extractIpcErrorName(error) === 'FileSaveConflictError') {
            throw new FileSaveConflictError(extractIpcErrorMessage(error));
          }
          throw new Error(extractIpcErrorMessage(error));
        }
        return {
          workspaceLocalId: args.projectId,
          worktreeLocalId: args.worktreeId,
          fileRootLocalId: root.repoId,
          path: args.relativePath,
          content: args.content,
          language: languageForPath(args.relativePath),
          size: response.sizeBytes,
          version: versionFrom(response.sizeBytes, response.modifiedAtMs),
          truncated: false,
          modifiedAt: new Date(response.modifiedAtMs).toISOString(),
        };
      },
      // The same load → update → save round trip the desktop projects store
      // uses; unknown section ids are dropped, never persisted.
      'activity.setSectionOrder': async (args) => {
        const order = args.order.filter(isActivitySectionId);
        const file = await this.loadProjects();
        const items = file.items.map((item) =>
          item.id === args.workspaceLocalId && item.type !== 'cowork'
            ? { ...item, activitySectionOrder: order }
            : item,
        );
        await channels.invokeVoid(C.projectsSave, items, undefined);
      },
      'activity.stopBackgroundTask': (args) =>
        channels.invoke(
          C.activityStopBgProcess,
          anyReply<CommandMap['activity.stopBackgroundTask']['result']>(),
          {
            projectId: args.projectId,
            worktreeId: args.worktreeId,
            chatId: args.chatId,
            taskId: args.taskId,
          },
        ),
      'workspace.create': async (args) => {
        const destinationDir = await channels.invoke(
          C.repoDefaultCloneDir,
          isString,
        );
        const workspace = await channels.invoke(
          C.workspaceAddFromRemote,
          recordWith<WireAddedWorkspace>('id'),
          { remoteUrl: args.remoteUrl, destinationDir },
        );
        await this.invalidateSessionSnapshot();
        // The guard checked only `id`; read the optional field as wire data.
        const operationId: unknown = workspace.scriptActionsOperationId;
        return {
          status: 'completed',
          workspaceId: workspace.id,
          ...(typeof operationId === 'string' && operationId !== ''
            ? { scriptActionsOperationId: operationId }
            : {}),
        };
      },
      'workspace.update': async (args) => {
        await channels.invokeVoid(C.workspaceUpdateMetadata, {
          workspaceId: args.workspaceId,
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.color !== undefined ? { color: args.color } : {}),
        });
        await this.invalidateSessionSnapshot();
      },
      // A code project's deletion retention (CAN-7438). Only the two fields
      // are sent, so the host leaves auto-archive settings unchanged.
      'workspace.setArchiveRetention': async (args) => {
        try {
          await channels.invokeVoid(C.workspaceSetArchiveRetention, {
            workspaceId: args.workspaceId,
            archiveRetentionDays: args.archiveRetentionDays,
          });
        } catch (error) {
          if (isChannelUnavailable(error)) {
            throw new Error(ARCHIVE_RETENTION_HOST_OUTDATED);
          }
          throw new Error(extractIpcErrorMessage(error));
        }
        await this.invalidateSessionSnapshot();
      },
      'workspace.delete': async (args) => {
        if (
          args.discardPendingRecovery !== undefined &&
          this.capabilities.worktreeRecoveryResolution !== true
        )
          throw new Error(
            "This desktop can't discard pending archive recovery.",
          );
        const item = await this.loadWorkspace(args.workspaceId);
        // CAN-5337: the interrupted deletion the person confirmed superseding.
        const pendingRecovery = args.discardPendingRecovery
          ? { discardPendingRecovery: args.discardPendingRecovery }
          : {};
        const superseded =
          args.supersedeInterruptedDeletion !== undefined
            ? {
                supersedeInterruptedDeletion: args.supersedeInterruptedDeletion,
              }
            : {};
        const remove = (): Promise<void> =>
          item.type === 'single-repo'
            ? channels.invokeVoid(C.projectDelete, {
                projectId: args.workspaceId,
                ...superseded,
                ...pendingRecovery,
              })
            : // Multi-repo and cowork workspaces share the workspace deletion path.
              channels.invokeVoid(C.workspaceDelete, {
                workspaceId: args.workspaceId,
                ...superseded,
                ...pendingRecovery,
              });
        // A CAN-7439 to CAN-7443 computer refuses a browser's
        // `discardPendingRecovery` (CAN-7444). Other deletions keep their
        // current errors.
        if (args.discardPendingRecovery)
          await onOutdatedHost(PROJECT_DELETION_DISCARD_HOST_OUTDATED, remove);
        else await remove();
        await this.invalidateSessionSnapshot();
      },
      'lifecycleJournal.inspect': () =>
        onOutdatedHost(LIFECYCLE_JOURNAL_HOST_OUTDATED, () =>
          channels.invoke(
            C.lifecycleJournalInspect,
            anyReply<CommandMap['lifecycleJournal.inspect']['result']>(),
          ),
        ),
      'lifecycleJournal.quarantine': (args) =>
        onOutdatedHost(LIFECYCLE_JOURNAL_HOST_OUTDATED, () =>
          channels.invoke(
            C.lifecycleJournalQuarantine,
            anyReply<CommandMap['lifecycleJournal.quarantine']['result']>(),
            args,
          ),
        ),
      'worktree.recovery.list': async (args) => {
        // Read only (CAN-7439): the list needs no action capability.
        if (this.capabilities.worktreeRecoveryReads !== true)
          throw new UnsupportedOperationError(
            'worktree.recovery.list',
            'Archive recovery is unavailable on this target.',
          );
        try {
          return await channels.invoke(
            C.worktreeRecoveryList,
            reply<CommandMap['worktree.recovery.list']['result']>(
              (value) =>
                WorktreeRecoveryListResultSchema.safeParse(value).success,
            ),
            args,
          );
        } catch (error) {
          // A computer from before CAN-7439 refuses the channel to direct
          // controllers; report it as unsupported, not as a failed check.
          // The unscoped coded check is deliberate: this catch wraps only the
          // list channel's own invoke, so any channel-unavailable code here
          // is that refusal, and the panel hides rather than reports it.
          if (
            isChannelUnavailableRejection(error, C.worktreeRecoveryList) ||
            isChannelUnavailable(error)
          )
            throw new UnsupportedOperationError(
              'worktree.recovery.list',
              'Archive recovery is unavailable on this computer.',
            );
          throw error;
        }
      },
      'worktree.recovery.resolve': async (args) => {
        if (this.capabilities.worktreeRecoveryResolution !== true)
          throw new UnsupportedOperationError(
            'worktree.recovery.resolve',
            'Archive recovery is unavailable on this target.',
          );
        // A CAN-7439 to CAN-7443 computer refuses the channel (CAN-7444).
        return onOutdatedHost(
          WORKTREE_RECOVERY_HOST_OUTDATED,
          () =>
            channels.invoke(
              C.worktreeRecoveryResolve,
              reply<CommandMap['worktree.recovery.resolve']['result']>(
                (value) =>
                  WorktreeRecoveryResolveResultSchema.safeParse(value).success,
              ),
              args,
            ),
          C.worktreeRecoveryResolve,
        );
      },
      'worktree.recovery.finish': async (args) => {
        if (this.capabilities.worktreeRecoveryResolution !== true)
          throw new UnsupportedOperationError(
            'worktree.recovery.finish',
            'Archive recovery is unavailable on this target.',
          );
        return onOutdatedHost(
          WORKTREE_RECOVERY_HOST_OUTDATED,
          () =>
            channels.invoke(
              C.worktreeRecoveryFinish,
              reply<CommandMap['worktree.recovery.finish']['result']>(
                (value) =>
                  WorktreeRecoveryFinishResultSchema.safeParse(value).success,
              ),
              args,
            ),
          C.worktreeRecoveryFinish,
        );
      },
      'worktree.recovery.setAside': async (args) => {
        if (
          this.capabilities.worktreeRecoveryResolution !== true ||
          this.capabilities.worktreeRecoverySetAside !== true
        )
          throw new UnsupportedOperationError(
            'worktree.recovery.setAside',
            'Archive recovery is unavailable on this target.',
          );
        return onOutdatedHost(
          WORKTREE_RECOVERY_HOST_OUTDATED,
          () =>
            channels.invoke(
              C.worktreeRecoverySetAside,
              reply<CommandMap['worktree.recovery.setAside']['result']>(
                (value) =>
                  WorktreeRecoverySetAsideResultSchema.safeParse(value).success,
              ),
              args,
            ),
          C.worktreeRecoverySetAside,
        );
      },
      // A CAN-7439 to CAN-7443 computer also refuses a browser's `recovery`
      // here, with the same code, so the same update message covers it.
      'worktree.discard.describe': (args) =>
        onOutdatedHost(WORKTREE_DISCARD_HOST_OUTDATED, () =>
          channels.invoke(
            C.worktreeDiscardDescribe,
            anyReply<CommandMap['worktree.discard.describe']['result']>(),
            {
              projectId: args.workspaceId,
              worktreeId: args.worktreeId,
              // CAN-7443: `recovery` only where worktree recovery has
              // settled, read per call. Elsewhere the computer answers the
              // plain description, as an older host that ignores the field
              // does, and a browser controller is refused the key outright,
              // so it is omitted rather than sent as `undefined`.
              ...(args.recovery && this.capabilities.worktreeRecovery === true
                ? { recovery: args.recovery }
                : {}),
              ...(args.retainedArchives === true
                ? { retainedArchives: true }
                : {}),
            },
          ),
        ),
      'worktree.discard': (args) =>
        onOutdatedHost(WORKTREE_DISCARD_HOST_OUTDATED, () =>
          channels.invoke(
            C.worktreeDiscard,
            anyReply<CommandMap['worktree.discard']['result']>(),
            {
              projectId: args.workspaceId,
              worktreeId: args.worktreeId,
              confirmation: args.confirmation,
              ...(args.retainedArchives === true
                ? { retainedArchives: true }
                : {}),
            },
          ),
        ),
      'workspace.delete.discard.describe': (args) =>
        onOutdatedHost(PROJECT_DELETION_DISCARD_HOST_OUTDATED, () =>
          channels.invoke(
            C.workspaceDeleteDiscardDescribe,
            anyReply<
              CommandMap['workspace.delete.discard.describe']['result']
            >(),
            {
              workspaceId: args.workspaceId,
              ...(args.retainedArchives === true
                ? { retainedArchives: true }
                : {}),
            },
          ),
        ),
      'workspace.reorder': async (args) => {
        await channels.invokeVoid(C.workspaceReorder, args);
        await this.invalidateSessionSnapshot();
      },
      'worktree.create': async (args) => {
        const item = await this.loadWorkspace(args.workspaceId);
        if (item.type === 'cowork') {
          throw new Error('Cannot create a worktree in a cowork project.');
        }
        const existingWorktreeIds =
          args.existingWorktreeIds ??
          presentValues(item.worktrees ?? [], hostWorktreeRowName);
        const base = {
          ...(args.baseBranch === undefined
            ? {}
            : { baseBranch: args.baseBranch }),
          ...(args.baseWorktreeId
            ? { baseWorktreeId: args.baseWorktreeId }
            : {}),
        };
        const created =
          item.type === 'multi-repo'
            ? await channels.invoke(
                C.workspaceCreateWorktree,
                isCreatedWorktree,
                {
                  workspaceId: args.workspaceId,
                  existingWorktreeIds,
                  ...base,
                },
              )
            : await channels.invoke(C.worktreeCreate, isCreatedWorktree, {
                projectId: args.workspaceId,
                repoPath: item.repoPath,
                existingWorktreeIds,
                ...base,
              });
        if (created.needsRepair === true) {
          throw new Error('The new worktree requires project repair.');
        }
        const fork = this.ports.forkWorktreeState;
        if (args.forkOpenTabs && args.baseWorktreeId && fork) {
          try {
            await fork({
              projectId: args.workspaceId,
              sourceWorktreeId: args.baseWorktreeId,
              destinationWorktreeId: created.id,
            });
          } catch (error: unknown) {
            // Creation already committed. Report it completed so a retry
            // cannot create a duplicate; the destination keeps its normal
            // empty-tab fallback.
            this.log(
              'Failed to carry open tabs to portal-created branched worktree',
              error,
            );
          }
        }
        await this.invalidateSessionSnapshot();
        return {
          status: 'completed',
          worktreeId: created.id,
          branchName: created.branchName,
          ...(created.setupPhase === 'git-pending' ||
          created.setupPhase === 'git-ready'
            ? { setupPhase: created.setupPhase }
            : {}),
        };
      },
      'worktree.update': async (args) => {
        let changed = false;
        try {
          if (args.label !== undefined) {
            await channels.invokeVoid(C.worktreeSetLabel, {
              projectId: args.workspaceId,
              worktreeId: args.worktreeId,
              ...(args.label !== null ? { label: args.label } : {}),
            });
            changed = true;
          }
          if (args.hidden !== undefined) {
            await channels.invokeVoid(C.worktreeSetHidden, {
              projectId: args.workspaceId,
              worktreeId: args.worktreeId,
              hidden: args.hidden,
            });
            changed = true;
          }
        } finally {
          if (changed) {
            await this.invalidateSessionSnapshot().catch(() => undefined);
          }
        }
      },
      'worktree.archive': async (args) => {
        if (args.recovery) {
          if (this.capabilities.worktreeRecovery !== true)
            return { status: 'transport-failed' };
          // Only the round trip settles as transport-failed. A reply that
          // breaks its contract is reported apart (CAN-7116); a malformed
          // answer to a sent archive stays unconfirmed, as it may have run.
          let channel: RemoteIpcChannel;
          let answer: unknown;
          try {
            const item = await this.loadWorkspace(args.workspaceId);
            if (item.type === 'cowork' || !args.recovery.expectedCreatedAt)
              return { status: 'transport-failed' };
            const worktrees = item.worktrees ?? [];
            const remainingWorktreeOrder = presentValues(
              worktrees,
              hostWorktreeRowId,
            ).filter((id) => id !== args.worktreeId);
            const request = {
              worktreeId: args.worktreeId,
              expectedCreatedAt: args.recovery.expectedCreatedAt,
              remainingWorktreeOrder,
              expectedRemainingWorktreeOrder: remainingWorktreeOrder,
              lockAfterArchive: args.recovery.intent === 'archive',
              typedRefusal: true,
              ...(args.expectedBranchName !== undefined
                ? { expectedBranchName: args.expectedBranchName }
                : {}),
              ...(args.deleteBranch !== undefined
                ? { deleteBranch: args.deleteBranch }
                : {}),
              ...(args.deleteWithoutRetentionIfMissing !== undefined
                ? {
                    deleteWithoutRetentionIfMissing:
                      args.deleteWithoutRetentionIfMissing,
                  }
                : {}),
            };
            channel =
              item.type === 'multi-repo'
                ? C.workspaceArchiveWorktree
                : C.worktreeArchive;
            answer =
              item.type === 'multi-repo'
                ? await channels.invoke(channel, anyReply<unknown>(), {
                    ...request,
                    workspaceId: args.workspaceId,
                  })
                : await channels.invoke(channel, anyReply<unknown>(), {
                    ...request,
                    projectId: args.workspaceId,
                    repoPath: item.repoPath,
                  });
          } catch (error) {
            if (error instanceof RemoteIpcMalformedReplyError)
              this.contractMismatch(error);
            return { status: 'transport-failed' };
          }
          const outcome = worktreeRemovalOutcome(answer);
          if (outcome.status === 'unconfirmed')
            this.contractMismatch(new RemoteIpcMalformedReplyError(channel));
          if (outcome.status === 'completed')
            await this.invalidateSessionSnapshot().catch(() => undefined);
          return outcome;
        }
        const item = await this.loadWorkspace(args.workspaceId);
        if (item.type === 'cowork') {
          throw new Error('Cannot archive a worktree in a cowork project.');
        }
        const worktrees = item.worktrees ?? [];
        const target = worktrees.find(
          (worktree) => hostWorktreeRowId(worktree) === args.worktreeId,
        );
        if (!target) {
          throw new Error('Worktree to archive was not found.');
        }
        const remainingWorktreeOrder = presentValues(
          worktrees,
          hostWorktreeRowId,
        ).filter((id) => id !== args.worktreeId);
        const requestOrder = {
          ...(args.mode !== undefined
            ? { lockAfterArchive: args.mode === 'archive' }
            : {}),
          remainingWorktreeOrder,
          expectedRemainingWorktreeOrder: remainingWorktreeOrder,
          ...(args.mode !== undefined && args.mode !== 'delete'
            ? { lockAfterArchive: true }
            : {}),
          ...(args.typedRefusal !== undefined
            ? { typedRefusal: args.typedRefusal }
            : {}),
          ...(args.expectedCreatedAt !== undefined
            ? { expectedCreatedAt: args.expectedCreatedAt }
            : target.createdAt
              ? { expectedCreatedAt: target.createdAt }
              : {}),
        };
        let result: unknown;
        if (item.type === 'multi-repo') {
          result = await channels.invoke(
            C.workspaceArchiveWorktree,
            anyReply<unknown>(),
            {
              workspaceId: args.workspaceId,
              worktreeId: args.worktreeId,
              ...requestOrder,
            },
          );
        } else {
          result = await channels.invoke(
            C.worktreeArchive,
            anyReply<unknown>(),
            {
              projectId: args.workspaceId,
              worktreeId: args.worktreeId,
              repoPath: item.repoPath,
              ...requestOrder,
            },
          );
        }
        await this.invalidateSessionSnapshot();
        return WorktreeArchiveResultSchema.parse(result);
      },
      'worktree.reorder': async (args) => {
        await channels.invokeVoid(C.worktreeReorder, args);
        await this.invalidateSessionSnapshot();
      },
      'workspace.claudeMd.save': async (args) => {
        await channels.invokeVoid(C.workspaceSaveClaudeMd, args);
        await this.invalidateSessionSnapshot();
      },
      'workspace.scripts.save': async (args) => {
        await channels.invokeVoid(C.workspaceMergeScripts, args);
        await this.invalidateSessionSnapshot();
      },
      // Saved as Portal's Orchestrator settings save applies the patch; an
      // invalid patch is refused by the computer before anything is written.
      // Refused for a custom Bot before the transport, as the read: the
      // patch would write the Orchestrator's settings. The Bot never goes on
      // the wire.
      'appAdvisor.settings.save': async ({ botId, ...patch }) => {
        if (!isDefaultBotTarget(botId)) {
          throw new UnsupportedOperationError(
            'appAdvisor.settings.save',
            OTHER_BOT_SETTINGS_UNAVAILABLE,
          );
        }
        const saved = await channels.invoke(
          C.appAdvisorSettingsPatch,
          isSettingsPatchResult,
          patch,
        );
        if (!saved.ok) {
          if (saved.code === 'instructions_changed')
            throw new OrchestratorInstructionsConflictError();
          throw new Error(saved.error ?? 'The settings were not saved.');
        }
        return typeof saved.instructionsRevision === 'string'
          ? saved.instructionsRevision
          : undefined;
      },
      // Scripts and hooks map onto the run/stop channels. The invoke settles
      // when the run completes; status still streams on the script and hook
      // event channels.
      'script.run': async (args) => {
        await channels.invokeVoid(C.scriptRun, toScriptRunRequest(args));
      },
      'script.cancel': async (args) => {
        await channels.invokeVoid(C.scriptStop, {
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          scriptKey: args.scriptKey,
        });
      },
      'hook.run': async (args) => {
        await channels.invokeVoid(C.hookRun, toHookRunRequest(args));
      },
      'hook.cancel': async (args) => {
        await channels.invokeVoid(C.hookStop, {
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          hookKey: args.hookKey,
        });
      },
      // Mirror of the main-process portal `runPipeline` flow: resolve the
      // worktree cwd, discover the project pipeline by id, load it, execute.
      'pipeline.run': async (args) => {
        const { projectId, worktreeId } = args;
        if (!projectId || !worktreeId) {
          throw new Error(
            'pipeline.run requires projectId and worktreeId on desktop.',
          );
        }
        if (args.cwd) {
          // The host resolves a relative cwd with containment checks; this
          // adapter cannot, so explicit overrides are refused.
          throw new UnsupportedOperationError(
            'pipeline.run',
            'pipeline.run with an explicit cwd is not supported by the desktop adapter.',
          );
        }
        const cwd = await channels.invoke(C.worktreeGetPath, isString, {
          projectId,
          worktreeId,
        });
        // A run chosen against another worktree's copy finds the workflow
        // there; main reads, checks and runs that copy (CAN-7513).
        const definitionCwd =
          args.definitionWorktreeId === undefined
            ? cwd
            : await channels.invoke(C.worktreeGetPath, isString, {
                projectId,
                worktreeId: args.definitionWorktreeId,
              });
        const discovered = await channels.invoke(
          C.pipelinesDiscoverProject,
          isIpcResult<WirePipelineInfo[]>(),
          definitionCwd,
        );
        if (!discovered.success || !discovered.data) {
          throw new Error(discovered.error ?? 'Unable to discover pipelines.');
        }
        const info = discovered.data.find(
          (pipeline) => pipeline.id === args.pipelineId,
        );
        if (!info?.filePath) {
          throw new Error('Pipeline not found.');
        }
        const detail = await channels.invoke(
          C.pipelinesGet,
          isIpcResult<WirePipelineData>(),
          { id: info.id, cwd: definitionCwd, filePath: info.filePath },
        );
        if (!detail.success || !detail.data) {
          throw new Error(detail.error ?? 'Unable to load pipeline.');
        }
        const modelConfig = toAgentModelConfig(args);
        const result = await channels.invoke(
          C.pipelinesExecute,
          isIpcResult<unknown>(),
          detail.data.content,
          {
            cwd,
            pipelineId: args.pipelineId,
            pipelineFilePath: info.filePath,
            repoPath: cwd,
            projectId,
            worktreeId,
            ...(args.planId ? { planId: args.planId } : {}),
            ...(args.inputs && Object.keys(args.inputs).length > 0
              ? { inputs: args.inputs }
              : {}),
            ...(modelConfig ? { modelConfig } : {}),
            // Main refuses the run when the file it loads is not the
            // revision the run was chosen against (CAN-7513).
            ...(args.expectedRevision !== undefined
              ? { expectedRevision: args.expectedRevision }
              : {}),
            ...(args.definitionWorktreeId !== undefined
              ? { definitionWorktreeId: args.definitionWorktreeId }
              : {}),
            // The run location (CAN-6187): main starts a targeted run
            // elsewhere or refuses it, never runs it here.
            ...(args.targetId !== undefined ? { targetId: args.targetId } : {}),
          },
        );
        if (!result.success) {
          throw new Error(
            result.error ?? 'Pipeline execution failed to start.',
          );
        }
      },
      'pipeline.cancel': async (args) => {
        const result = await channels.invoke(
          C.pipelinesCancelExecution,
          isIpcResult<unknown>(),
          args.executionId,
        );
        if (!result.success) {
          throw new Error(
            result.error ?? 'Unable to cancel pipeline execution.',
          );
        }
      },
      // PR git actions: commit_and_push, push and pull map onto the GitHub
      // channels; create and update_base_branch have no faithful channel.
      'pr.action': async (args) => {
        const projectId = args.workspaceLocalId;
        const worktreeId = args.worktreeLocalId;
        switch (args.action) {
          case 'commit_and_push': {
            const repos = await channels.invoke(
              C.worktreeListRepoEntries,
              arrayReply<WireWorktreeRepoEntry[]>(),
              { projectId, worktreeId },
            );
            const allowed = args.repoIds?.length ? new Set(args.repoIds) : null;
            const selected = allowed
              ? repos.filter((repo) => allowed.has(repo.repoId))
              : repos;
            const response = await channels.invoke(
              C.githubCommitAndPush,
              isCommitAndPush,
              {
                projectId,
                worktreeId,
                // Pin the caller's message to every targeted repo so the host
                // uses it verbatim instead of generating one per repo.
                messages: selected.map((repo) => ({
                  repoId: repo.repoId,
                  repoName: repo.repoName,
                  message: args.commitMessage,
                })),
                ...(args.repoIds?.length ? { repoIds: args.repoIds } : {}),
              },
            );
            // Per-repo failures arrive in the reply; the Portal service is
            // fail-fast, so a partial failure rejects here too.
            const failed = response.failedRepos.map(
              (repo) => `${repo.repoName}: ${repo.error}`,
            );
            const pendingAgents = response.agentResolutionRepos.map(
              (repo) => `${repo.repoName} (${repo.kind})`,
            );
            if (failed.length > 0 || pendingAgents.length > 0) {
              const parts: string[] = [];
              if (failed.length > 0) {
                parts.push(`failed repos — ${failed.join('; ')}`);
              }
              if (pendingAgents.length > 0) {
                parts.push(
                  `repos pending agent conflict resolution — ${pendingAgents.join('; ')}`,
                );
              }
              throw new Error(
                `commit_and_push did not complete for all repos: ${parts.join(' | ')}`,
              );
            }
            return;
          }
          case 'push': {
            if (args.repoIds?.length) {
              // `PushOnlyRequest` has no repo scoping; refusing beats
              // silently pushing every repo in the worktree.
              throw new UnsupportedOperationError(
                'pr.action',
                'pr.action push with repo scoping is not supported by the desktop adapter.',
              );
            }
            await channels.invokeVoid(C.githubPushOnly, {
              projectId,
              worktreeId,
            });
            return;
          }
          case 'pull': {
            if (args.repoIds?.length) {
              throw new UnsupportedOperationError(
                'pr.action',
                'pr.action pull with repo scoping is not supported by the desktop adapter.',
              );
            }
            await channels.invokeVoid(C.githubPull, { projectId, worktreeId });
            return;
          }
          case 'create':
            // The host's createPr generates its own title and body and does
            // not accept the explicit ones the Portal contract requires.
            throw new UnsupportedOperationError(
              'pr.action',
              'pr.action create is not yet bridged on desktop; the desktop createPr IPC does not accept an explicit title/body.',
            );
          case 'update_base_branch':
            // Needs a PR number the payload lacks and no channel resolves.
            throw new UnsupportedOperationError(
              'pr.action',
              'pr.action update_base_branch is not yet bridged on desktop; resolving the PR number requires a PR-status query IPC.',
            );
          default:
            // Worktree PR actions (get_actions, create_auto, merge), cloud
            // commit and cancel: no desktop channel honors these payloads.
            // The renderer adapter used to resolve them without effect.
            throw new UnsupportedOperationError(
              'pr.action',
              `pr.action ${args.action} is not available over this connection.`,
            );
        }
      },
      'pr.create': () =>
        Promise.reject(
          new UnsupportedOperationError(
            'pr.create',
            'pr.create is not yet bridged on desktop; the desktop createPr IPC does not accept an explicit title/body.',
          ),
        ),
      'pr.refresh': async (args) => {
        await channels.invokeVoid(C.githubRequestRefresh, {
          projectId: args.workspaceLocalId,
          worktreeId: args.worktreeLocalId,
        });
      },
      'plan.update': async (args) => {
        const request = toUpdateTrackedPlanRequest(args);
        const updated = this.ports.plans
          ? await this.ports.plans.update(request)
          : await channels.invoke(
              C.trackedPlansUpdate,
              anyReply<unknown>(),
              request,
            );
        if (!updated) {
          throw new Error('Plan not found.');
        }
      },
      'sourceRepository.star': () =>
        channels.invoke(
          C.settingsStarSourceRepository,
          anyReply<CommandMap['sourceRepository.star']['result']>(),
        ),
      // Turn-level thumbs (CAN-1521). Both host handlers resolve: an
      // unreachable cloud queues the rating in the local outbox.
      'turnFeedback.rate': async (args) => {
        const response = await channels.invoke(
          C.turnFeedbackRate,
          recordReply<WireTurnFeedbackRated>(),
          {
            clientUserMessageId: args.clientUserMessageId,
            // Required, never defaulted: the host rejects an empty id, so a
            // substitute would silently discard the rating.
            clientChatId: args.clientChatId,
            rating: args.rating,
            ...(args.provider ? { provider: args.provider } : {}),
            ...(args.model ? { model: args.model } : {}),
            ...(args.eventType ? { eventType: args.eventType } : {}),
            ...(args.chatMode ? { chatMode: args.chatMode } : {}),
          },
        );
        return response.feedbackId ? { feedbackId: response.feedbackId } : {};
      },
      'turnFeedback.clear': async (args) => {
        await channels.invokeVoid(C.turnFeedbackClear, {
          clientUserMessageId: args.clientUserMessageId,
          ...(args.feedbackId ? { feedbackId: args.feedbackId } : {}),
        });
      },
      'turnFeedback.detail': async (args) => {
        await channels.invokeVoid(C.turnFeedbackDetail, {
          clientUserMessageId: args.clientUserMessageId,
          ...(args.feedbackId ? { feedbackId: args.feedbackId } : {}),
          ...(args.reason ? { reason: args.reason } : {}),
          ...(args.comment ? { comment: args.comment } : {}),
        });
      },
      'account.installUpdateEmails.set': (args) =>
        channels.invoke(
          C.settingsSaveInstallUpdateEmailPreference,
          anyReply<CommandMap['account.installUpdateEmails.set']['result']>(),
          { enabled: args.enabled },
        ),
      'account.artifactShareEmails.set': (args) =>
        channels.invoke(
          C.settingsSaveArtifactShareEmailPreference,
          isArtifactShareEmailPreferenceReply,
          { enabled: args.enabled },
        ),
      // The host applies the update to the latest stored record inside its
      // serialized preferences write, so a dismissal is never dropped.
      'onboardingTips.update': (update) =>
        channels.invoke(
          C.preferencesUpdateOnboardingTips,
          anyReply<CommandMap['onboardingTips.update']['result']>(),
          update,
        ),
      'claudeMods.surfaceCommand': (args) =>
        channels.invoke(
          C.claudeModSurfaceCommand,
          anyReply<CommandMap['claudeMods.surfaceCommand']['result']>(),
          args,
        ),
      'claudeMods.update': (args) =>
        channels.invoke(
          C.claudeModsUpdate,
          anyReply<CommandMap['claudeMods.update']['result']>(),
          args,
        ),
      // The host stamps the time inside the serialized preferences write.
      'suggestions.update': (update) =>
        channels.invoke(
          C.preferencesUpdateSuggestions,
          anyReply<CommandMap['suggestions.update']['result']>(),
          update,
        ),
    };
  }

  private createSubscribeHandlers(
    terminal: TerminalHandlers,
  ): Omit<
    SubscribeHandlers,
    | 'appAdvisor.changed'
    | 'worktree.activityChanged'
    | 'chat.transientRetry'
    | 'chat.gatewayTurnFailed'
  > {
    const channels = this.channels;
    return {
      ...terminal.subscriptions,
      'claudeMods.surface': (handler, filter) =>
        channels.listen(
          C.claudeModSurfacePush,
          isClaudeModSurfacePushEvent,
          (event) => {
            if (
              (filter?.projectId !== undefined &&
                filter.projectId !== event.projectId) ||
              (filter?.worktreeId !== undefined &&
                filter.worktreeId !== event.worktreeId) ||
              (filter?.chatLocalId !== undefined &&
                filter.chatLocalId !== event.chatId)
            )
              return;
            handler({ ...event, occurredAt: this.now() });
          },
        ),
      'delegation.lifetimeChanged': (handler, filter) =>
        channels.listen(
          C.managedDelegationLifetimeChanged,
          recordReply<
            Omit<DomainEventMap['delegation.lifetimeChanged'], 'occurredAt'>
          >(),
          (event) => {
            if (
              (filter?.projectId !== undefined &&
                filter.projectId !== event.projectId) ||
              (filter?.worktreeId !== undefined &&
                filter.worktreeId !== event.worktreeId)
            ) {
              return;
            }
            handler({ ...event, occurredAt: this.now() });
          },
        ),
      'workspace-context.changed': (handler) =>
        channels.listen(
          C.workspaceContextChanged,
          isWorkspaceContextBroadcast,
          (broadcast) => {
            const { reason, ...state } = broadcast;
            handler({ occurredAt: this.now(), state, reason });
          },
        ),
      'org-projects.changed': (handler) =>
        channels.listen(
          C.orgProjectsChanged,
          isOrgProjectCatalogSnapshot,
          (snapshot) => {
            const context = parseWorkspaceContext(snapshot.context);
            if (!context) return;
            this.orgProjectBroadcasts.set(snapshot.context, snapshot);
            try {
              handler({
                occurredAt: snapshot.fetchedAt,
                context,
                reason: 'catalog',
              });
            } finally {
              this.orgProjectBroadcasts.delete(snapshot.context);
            }
          },
        ),
      'org-projects.setup-progress': (handler) =>
        channels.listen(
          C.orgProjectsSetupProgress,
          isOrgProjectSetupProgress,
          (progress) => handler({ progress, occurredAt: progress.updatedAt }),
        ),
      'installedItems.changed': (handler) =>
        channels.listen(
          C.installedItemsChanged,
          anyReply<unknown>(),
          (payload) => {
            const notice = PluginInstallRefreshNoticeSchema.safeParse(payload);
            handler({
              occurredAt: this.now(),
              ...(notice.success ? notice.data : {}),
            });
          },
        ),
      'cloneJobs.changed': (handler) =>
        channels.listen(C.cloneJobsChanged, Array.isArray, (raw) => {
          const jobs = toPortableCloneJobs(raw);
          if (jobs) handler({ jobs, occurredAt: this.now() });
        }),
      'scriptActions.changed': (handler, filter) =>
        channels.listen(
          C.scriptActionsChanged,
          isScriptActionsContext,
          (context) => {
            if (
              (filter?.projectId !== undefined &&
                filter.projectId !== context.projectId) ||
              (filter?.worktreeId !== undefined &&
                filter.worktreeId !== context.worktreeId)
            )
              return;
            handler({ ...context, occurredAt: this.now() });
          },
        ),
      // The local desktop's link is always active: emit once and hand back a
      // no-op unsubscribe. Remote transports supply their own status.
      'connection.status': (handler) => {
        if (this.ports.subscribeConnectionStatus) {
          return this.ports.subscribeConnectionStatus(handler);
        }
        handler({ status: 'active', occurredAt: this.now() });
        return noopUnsubscribe;
      },
      'session.snapshot-stale': (handler) =>
        channels.listen(C.desktopSessionSnapshotStale, anyPayload, () => {
          handler({ occurredAt: this.now() });
        }),
      'onboardingTips.changed': (handler) =>
        this.capabilities.onboardingTips === true
          ? channels.listen(C.preferencesChanged, anyPayload, () => {
              handler({ occurredAt: this.now() });
            })
          : noopUnsubscribe,
      'chat.message': (handler, filter) =>
        subscribeChatMessages(
          {
            subscribeChatEvents: this.subscribeChatEvents,
            isCoworkChatTarget:
              this.ports.isCoworkChatTarget ??
              ((projectId): boolean =>
                projectId === STANDALONE_CHAT_PROJECT_ID),
            ...(this.ports.toolFamilyFor !== undefined
              ? { toolFamilyFor: this.ports.toolFamilyFor }
              : {}),
            now: this.now,
          },
          handler,
          filter,
        ),
    };
  }

  query<K extends QueryName>(
    name: K,
    args: QueryMap[K]['args'],
  ): Promise<QueryMap[K]['result']> {
    return this.queryHandlers[name](args);
  }

  command<K extends CommandName>(
    name: K,
    args: CommandMap[K]['args'],
  ): Promise<CommandMap[K]['result']> {
    return this.commandHandlers[name](args);
  }

  subscribe<K extends DomainEventName>(
    name: K,
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ): Unsubscribe {
    return this.subscribeHandlers[name](handler, filter);
  }
}

/** The host's clone jobs; a reply that is not a list rejects. */
async function readCloneJobs(
  channels: ChannelClient,
): Promise<QueryMap['cloneJobs.list']['result']> {
  const jobs = toPortableCloneJobs(
    await channels.invoke(C.cloneJobsList, anyReply<unknown>()),
  );
  if (!jobs) throw new RemoteIpcMalformedReplyError(C.cloneJobsList);
  return jobs;
}

/** A quota projection reply; an invalid one rejects. */
function readProviderUsage(
  channel: RemoteIpcChannel,
  value: unknown,
): QueryMap['providerUsage.get']['result'] {
  const projection = readRemoteControlProviderUsage(value);
  if (!projection) throw new RemoteIpcMalformedReplyError(channel);
  return projection;
}

/**
 * A `CanopyClient` over `transport`, with host services from `ports`. The
 * transport must not replay an invoke after a disconnect (see
 * `RemoteIpcTransport`); this adapter never retries a call either.
 */
export function createIpcCanopyClient(
  transport: RemoteIpcTransport,
  ports: IpcCanopyClientPorts,
): CanopyClient {
  return new PortableIpcCanopyClient(transport, ports);
}
