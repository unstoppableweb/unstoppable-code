import { chatStateConstructionRefusal } from '../services/chat-state-construction-gate';
import { BOT_MODE_CHECK_FAILED_MESSAGE } from '@canopy/desktop-shared/node/approvals/bot-mode-call';
import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TaskMonitoringReceipt } from '@canopy/agent-actions/families/projects/receipts';
import {
  CanopyClientError,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { localLabsChoicesPath } from '@canopy/core-platform/local-sandbox/labs-choice';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  boundBotMonitorTitle,
  BotMonitorError,
} from '@canopy/core-runtime/node/bots/monitor-store';
import {
  BOT_MONITOR_LIMIT_MESSAGE,
  type BotMonitorChatTerminalInput,
} from '@canopy/core-runtime/node/bots/monitors';
import type {
  BotProposalBrief,
  BotProposalBriefPort,
} from '@canopy/core-runtime/node/bots/proposal-notices';
import {
  BotProposalError,
  createBotProposalStore,
  type BotProposalFailure,
  type BotProposalStore,
} from '@canopy/core-runtime/node/bots/proposal-store';
import type { BotProposalProposeResult } from '@canopy/core-runtime/node/bots/proposals';
import { checkInDueCount } from '@canopy/core-runtime/node/bots/work-check-ins';
import type {
  AppendOutcome,
  ChatStorage,
  TaskChatRef,
} from '@canopy/core-runtime/node/bots/task-result-delivery';
import type { BotActivityStop } from '@canopy/core-runtime/node/bots/archive';
import type {
  PersistedChatMessage,
  TaskCreator,
} from '@canopy/desktop-shared/types';
import { chatDisplayLabel } from '@canopy/protocol';
import {
  BOT_GRANTS,
  type BotArchiveParams,
  type BotArchiveProgressParams,
  type BotArchiveProgressResult,
  type BotArchiveResult,
  type BotCreateParams,
  type BotDeleteParams,
  CORE_BOTS_PROPOSALS_SCHEMA_REVISION,
  CORE_BOTS_OWNER_SCOPE_SCHEMA_REVISION,
  BOT_APPROVAL_LIMITS,
  botApprovalCallBytes,
  type BotToolCheckParams,
  type BotToolCheckResult,
  type BotApprovalAnswerParams,
  type BotApprovalAnswerResult,
  type BotApprovalClaimParams,
  type BotApprovalClaimResult,
  type BotApprovalListParams,
  type BotModeException,
  type BotTurnContext,
  type BotTurnContextRequest,
  type BotTurnJoinRequest,
  type BotTurnRefusal,
  type BotUploadRule,
  type BotApprovalRemoveRuleParams,
  type BotApprovalRemoveRuleResult,
  type BotApprovalResolveParams,
  type BotApprovalResolveResult,
  type BotApprovalRow,
  type BotSuggestionClaimParams,
  type BotSuggestionClaimResult,
  type BotWorkApplyParams,
  type BotDecisionsAnswerParams,
  type BotDecisionsAnswerResult,
  type BotDecisionsApplyParams,
  type BotDecisionsApplyResult,
  type BotDecisionsListParams,
  type BotDecisionsListResult,
  type BotDecisionsReadArtifactParams,
  type BotDecisionsReadArtifactResult,
  type BotWorkApplyResult,
  type BotWorkListParams,
  type BotWorkListResult,
  type BotSignInListParams,
  type BotSignInListResult,
  type BotSignInRecordParams,
  type BotSignInRecordResult,
  type BotSignInResolveParams,
  type BotSignInResolveResult,
  type BotEventsItem,
  type BotGetParams,
  type BotHeldTasksListResult,
  type BotLegacyMigrationGetResult,
  type BotLegacyMigrationListing,
  type BotLegacyMigrationRunParams,
  type BotLegacyMigrationRunResult,
  type BotListResult,
  type BotMonitorNotifyParams,
  type BotMonitorStartParams,
  type BotMonitorStartResult,
  type BotMonitorStopParams,
  type BotMonitorStopResult,
  type BotMonitorsListResult,
  type BotPlacementPinsSetParams,
  type BotPlacementUpdateParams,
  type BotPrimarySetParams,
  type BotProposalAnswerParams,
  type BotProposalAnswerResult,
  type BotProposalCreateParams,
  type BotProposalView,
  type BotProposer,
  type BotRecord,
  type BotResult,
  type BotRoutineUndoView,
  type BotSetPinsParams,
  type BotSettingsGetParams,
  type BotSettingsGetResult,
  type BotCheckInsGetParams,
  type BotCheckInsGetResult,
  type BotTriggersGetParams,
  type BotTriggersGetResult,
  type BotBrowserProfileGetParams,
  type BotBrowserProfileGetResult,
  type BotSettingsSaveParams,
  type BotSettingsSaveResult,
  type BotSharedUpdateApplyParams,
  type BotSharedUpdateApplyResult,
  type BotSharedUpdateDismissParams,
  type BotSharedUpdateDismissResult,
  type BotSharedUpdatesCheckParams,
  type BotSharedUpdatesCheckResult,
  type BotSharedUpdateReviewParams,
  type BotSharedUpdateReviewResult,
  type BotUnarchiveParams,
  type BotUpdateParams,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerRequest,
  BOT_ARCHIVE_SHARE_REFUSALS,
  BOT_CHECK_IN_WATCHER_KIND,
  BOT_DECISION_WATCHER_KIND,
  normalizeBotWorkAtOnce,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { RemoteBotMode } from '@canopy/protocol/remote-control/bot-mode-read';
import { recordBotCheckInSend } from '../bots/work-telemetry';
import {
  OrchestratorInstructionsConflictError,
  type ChatAgentSentInfo,
} from '@canopy/protocol/remote-control/shell';
import { BotInstructionsConflictError } from '@canopy/core-runtime/node/bots/bot-home';
import {
  createBotInstructionsChatChanges,
  type BotInstructionsChatChanges,
} from '@canopy/core-runtime/node/bots/instructions-change';
import { UnsupportedInstructionLayoutError } from '@canopy/core-runtime/node/workspace/instruction-files';
import { DiscoveryError } from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import type { AgentActionErrorCode } from '@canopy/protocol/agent-action-errors';
import {
  BotHomeUnavailableError,
  readBotInstructions,
  saveBotInstructions,
} from '../bots/bot-home';
import { isBotDecisionsEnabled } from '../bots/bot-decisions-rollout';
import { isBotsExperimentEnabled } from '../bots/gate';
import { readBotPrimary } from '../bots/primary-chat';
import {
  notifyBotSignInsChanged,
  notifyBotWorkWritten,
  onBotMonitorsWritten,
} from '../bots/registry-change-events';
import {
  botArchiveLifecycle,
  BotRegistryError,
  getBotRegistryStore,
  onBotRegistryCommitted,
  readBotRegistryLoadState,
  resetMainBotStoreContextForTesting,
} from '../bots/store-runtime';
import { getBotVisibility } from '../bots/visibility';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  getDaemonPipelineOwnerClient,
  isDaemonOwnerClaimUnsupported,
  isDaemonOwnerUnavailable,
  type ElectronDaemonOwnerClient,
} from '../canopy-runtime/electron-daemon-owner';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { writeFileAtomically } from './atomic-file';
import { logMainProcessInfo, logMainProcessWarn } from './main-process-logging';
import { isErrnoException } from './type-guards';
import { getBotProposalsFilePath, getDataDir } from './paths';
import {
  ensureDaemonPipelineOwnerSettlement,
  onDaemonPipelineOwnerClosed,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';

export const DAEMON_BOTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function isDaemonBotsHost(): boolean {
  const platform = hostPlatform();
  return platform !== null && DAEMON_BOTS_PLATFORMS[platform] === true;
}

let ownerClaimUnsupported = false;

function selectDaemonBotsRoute(): boolean {
  return daemonBotsRouteUnselectedReason() === null;
}

type DaemonBotsUnavailableReason =
  | 'not_daemon_host'
  | 'owner_claim_unsupported'
  | 'daemon_latched'
  | 'daemon_unreachable'
  | 'operation_not_served'
  | 'gate_mirror_failed';

function daemonBotsRouteUnselectedReason(): DaemonBotsUnavailableReason | null {
  if (!isDaemonBotsHost()) return 'not_daemon_host';
  if (ownerClaimUnsupported) return 'owner_claim_unsupported';
  if (getElectronDaemonHealth().isLatched()) return 'daemon_latched';
  return null;
}

let routeLifetime = new AbortController();
const activeProposalAdmissions = new Map<
  string,
  { readonly assertCurrent?: () => true; readonly signal?: AbortSignal }
>();
let instructionChangesSingleton: BotInstructionsChatChanges | null = null;

export function getBotInstructionsChatChanges(): BotInstructionsChatChanges {
  return (instructionChangesSingleton ??= createBotInstructionsChatChanges({
    io: {
      read: readBotInstructions,
      save: saveBotInstructions,
    },
    isBotLive: async (botId) =>
      isBotsExperimentEnabled() &&
      (await getBotVisibility().readVisibleBots()).some(
        (bot) => bot.botId === botId,
      ),
  }));
}

function daemonB2UnavailableError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.bots.storageFailed',
    message,
    details: { reason: 'storage_failed' },
    retry: { kind: 'never' },
  });
}

function parseAdmissionErrorCode(value: unknown): AgentActionErrorCode {
  switch (value) {
    case 'advisor_access_disabled':
    case 'not_found':
    case 'unsupported_action':
    case 'unknown_bot':
    case 'execution_failed':
    case 'validation_failed':
    case 'owner_context_unavailable':
    case 'policy_blocked':
      return value;
    default:
      return 'advisor_access_disabled';
  }
}

function extractAdmissionFailure(error: unknown): DiscoveryError | null {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : null;
  if (!payload) return null;
  const details: unknown = payload.details;
  if (
    typeof details !== 'object' ||
    details === null ||
    !('reason' in details) ||
    details.reason !== 'admission_revoked'
  ) {
    return null;
  }
  const errorCode =
    'errorCode' in details
      ? parseAdmissionErrorCode(details.errorCode)
      : 'advisor_access_disabled';
  const errorMessage =
    'errorMessage' in details && typeof details.errorMessage === 'string'
      ? details.errorMessage
      : payload.message;
  return new DiscoveryError(errorCode, errorMessage);
}

async function markBotSessionsChangedInMain(botId: BotId): Promise<void> {
  try {
    const { markBotSessionsForInstructionsChange } =
      await import('@canopy/core-runtime/node/agent/session');
    markBotSessionsForInstructionsChange(projectIdForBotId(botId));
  } catch (error) {
    logBotsWarn(
      'Saved instructions reach running chats at their next session.',
      error,
    );
  }
}

const BOTS_EFFECTIVE_GATE_RELATIVE_PATH = [
  'labs-experiments',
  'bots-effective.json',
] as const;

let queuedBotsGate: {
  generation?: string;
  readonly dataDir: string;
  readonly enabled: boolean;
} | null = null;
let botsGateSyncQueue: Promise<boolean> = Promise.resolve(true);
let stopLabsGateSync: (() => void) | null = null;

export function isCurrentBotsGateGeneration(generation: string): boolean {
  return (
    stopLabsGateSync !== null &&
    queuedBotsGate?.generation === generation &&
    queuedBotsGate.enabled &&
    queuedBotsGate.dataDir === getDataDir() &&
    isBotsExperimentEnabled()
  );
}

export async function syncEffectiveBotsGateForDaemon(): Promise<
  string | false
> {
  if (!botOwnerHandlerRegistered) registerDaemonBotOwnerHandler();
  const pending = syncBotsGateForDaemon();
  if (!(await pending)) return false;
  await ensureDaemonPipelineOwnerSettlement();
  const generation = queuedBotsGate?.generation;
  return pending === botsGateSyncQueue &&
    generation &&
    isCurrentBotsGateGeneration(generation)
    ? generation
    : false;
}

export function syncBotsGateForDaemon(
  enabled = isBotsExperimentEnabled(),
): Promise<boolean> {
  const dataDir = getDataDir();
  if (
    queuedBotsGate !== null &&
    queuedBotsGate.dataDir === dataDir &&
    queuedBotsGate.enabled === enabled
  ) {
    return botsGateSyncQueue;
  }
  const entry: NonNullable<typeof queuedBotsGate> = { dataDir, enabled };
  queuedBotsGate = entry;
  const targetPath = join(dataDir, ...BOTS_EFFECTIVE_GATE_RELATIVE_PATH);
  const payload = `${JSON.stringify({ version: 1, enabled })}\n`;
  const next = botsGateSyncQueue
    .catch(() => false)
    .then(async (): Promise<boolean> => {
      try {
        await mkdir(dirname(targetPath), { recursive: true });
        await writeFileAtomically(targetPath, payload, { mode: 0o600 });
        if (enabled) entry.generation = randomUUID();
        return true;
      } catch (error) {
        if (queuedBotsGate === entry) {
          queuedBotsGate = null;
        }
        logMainProcessWarn(
          'Failed to mirror Bots Labs gate for core-daemon',
          error,
        );
        return false;
      }
    });
  botsGateSyncQueue = next;
  return next;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function syncBotsGateDisabledIfFileExists(): Promise<void> {
  const dataDir = getDataDir();
  if (
    queuedBotsGate !== null &&
    queuedBotsGate.dataDir === dataDir &&
    queuedBotsGate.enabled === false
  ) {
    return;
  }
  if (
    queuedBotsGate !== null &&
    queuedBotsGate.dataDir === dataDir &&
    queuedBotsGate.enabled === true
  ) {
    await syncBotsGateForDaemon(false);
    return;
  }
  await botsGateSyncQueue.catch(() => false);
  const effectivePath = join(dataDir, ...BOTS_EFFECTIVE_GATE_RELATIVE_PATH);
  const choicesPath = localLabsChoicesPath(dataDir);
  const [hasEffective, hasChoices] = await Promise.all([
    fileExists(effectivePath),
    fileExists(choicesPath),
  ]);
  if (!hasEffective && !hasChoices) {
    return;
  }
  if (!isBotsExperimentEnabled()) {
    await syncBotsGateForDaemon(false);
  }
}

function disconnectSharedDaemonStream(): void {
  if (sharedEventsRetryTimer !== null) {
    clearTimeout(sharedEventsRetryTimer);
    sharedEventsRetryTimer = null;
  }
  sharedEventsStream?.close();
  sharedEventsStream = null;
  sharedEventsAttempt = 0;
  sharedEventsLoggedMissingStream = false;
}

function ensureLabsGateSyncSubscribed(): void {
  if (stopLabsGateSync !== null) return;
  try {
    const labs = getLabsExperimentsService();
    stopLabsGateSync = labs.onSnapshotChanged(() => {
      const enabled = isBotsExperimentEnabled();
      if (enabled) {
        void syncBotsGateForDaemon(true);
        if (botEventListeners.size > 0 && sharedEventsStream === null) {
          void connectSharedBotEvents(sharedEventsGeneration);
        }
        if (botOwnerHandlerRegistered) {
          startBotOwnerDeliveryConnection();
        }
      } else {
        void syncBotsGateDisabledIfFileExists();
        disconnectSharedDaemonStream();
      }
    });
  } catch {}
}

async function getPeerClient(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('bots', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:bots',
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      BOT_GRANTS.read,
      BOT_GRANTS.placementWrite,
      BOT_GRANTS.monitorsWrite,
    ],
  };
  return (
    await getElectronDaemonConnections().get(caller, routeLifetime.signal)
  ).client;
}

async function getOwnerClient(): Promise<ElectronDaemonOwnerClient> {
  getElectronDaemonHealth().setConsumerEnabled('bots', true);
  return getDaemonPipelineOwnerClient();
}

function isPreSendDaemonUnavailable(error: unknown): boolean {
  return (
    daemonUnreachableReason(error) !== null || isDaemonOwnerUnavailable(error)
  );
}

function notePreSendFallback(error: unknown): void {
  const reason = daemonUnreachableReason(error);
  if (isDaemonOwnerClaimUnsupported(error)) ownerClaimUnsupported = true;
  else if (reason !== null) {
    getElectronDaemonHealth().noteFallback('bots', reason);
  }
}

function toOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

const DEFINITE_REFUSAL_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set(
  [
    'invalid_argument',
    'unauthenticated',
    'permission_denied',
    'not_found',
    'already_exists',
    'conflict',
    'failed_precondition',
    'capability_unavailable',
  ],
);

function isDefiniteRefusal(payload: CanopyErrorPayload): boolean {
  return (
    DEFINITE_REFUSAL_KINDS.has(payload.kind) &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

function toPostSendWriteError(
  error: unknown,
  clientAborted: boolean,
  keyed: boolean,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof CanopyClientError) {
    if (isDefiniteRefusal(error.payload)) {
      return new CanopyOperationError(error.payload, error);
    }
    if (clientAborted && keyed) {
      return new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.bots.storageFailed',
          message: 'The Bots registry request may have completed.',
          retry: { kind: 'same_idempotency_key' },
        },
        error,
      );
    }
    return new CanopyOperationError(error.payload, error);
  }
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.bots.storageFailed',
      message: clientAborted
        ? keyed
          ? 'The Bots registry request may have completed.'
          : 'The Bots request may have completed. Reload to confirm.'
        : 'The Bots registry could not be updated.',
      retry: keyed ? { kind: 'same_idempotency_key' } : { kind: 'never' },
    },
    error,
  );
}

function logBotsWarn(message: string, error?: unknown): void {
  logMainProcessWarn(`[bots] ${message}`, error);
}

interface TaskResultChatStatePort {
  appendIdleChatDisplayMessage(
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    message: PersistedChatMessage,
    options?: { readonly canAppend?: () => boolean },
  ): Promise<AppendOutcome>;
}

async function loadChatStateService(): Promise<TaskResultChatStatePort> {
  const { getChatStateService } =
    await import('../services/chat-state-service');
  return getChatStateService();
}

async function readProposerAuthorizedProjects(
  proposer: BotProposer,
): Promise<{ projectId: string; displayName: string }[]> {
  const { listAuthorizedProjects } =
    await import('../project-discovery/owner-policy');
  const projects = await listAuthorizedProjects(
    proposer.kind === 'project_agent'
      ? {
          kind: 'project_agent',
          projectId: proposer.projectId,
          worktreeId: proposer.worktreeId,
          chatId: proposer.chatId,
        }
      : { kind: 'app_advisor', chatId: proposer.chatId },
  );
  return projects
    .filter((project) => !project.synthetic)
    .map((project) => ({
      projectId: project.projectId,
      displayName: project.displayName,
    }));
}

async function readMainChatArchived(
  proposer: BotProposer,
): Promise<boolean | null> {
  const { readLedgerChatArchived } =
    await import('../ledger/session-end-sweep-ports');
  return readLedgerChatArchived(
    { projectId: proposer.projectId, worktreeId: proposer.worktreeId },
    proposer.chatId,
  );
}

async function resolveTaskResultSenderDisplay(
  task: TaskChatRef,
  source: ChatStorage,
): Promise<ChatAgentSentInfo> {
  let chatTitle = 'Task';
  try {
    const { readChatTabsFile } = await import('./chat-tabs-reader');
    const tabs = await readChatTabsFile(source.projectId, source.worktreeId, {
      chatIds: [source.chatId],
      pageOnly: true,
    });
    const tab = tabs.tabs.find((candidate) => candidate.id === source.chatId);
    if (tab) {
      chatTitle = chatDisplayLabel({
        customTitle: tab.customTitle,
        description: tab.description,
        title: tab.title,
        liveTitle: tab.title,
        fallback: 'Task',
      }).slice(0, 256);
    }
  } catch {}
  if (task.kind === 'bot') {
    return {
      sender: {
        kind: 'bot',
        botId: task.botId,
        taskId: task.taskId,
        chatId: task.chatId,
      },
      chatTitle,
      projectLabel: '',
    };
  }
  let projectLabel = '';
  let projectType: 'code' | 'cowork' = 'code';
  try {
    const { readWorkspaceIndexEntry } = await import('./sidebar-items');
    const workspace = await readWorkspaceIndexEntry(task.projectId);
    projectLabel = workspace?.name.trim().slice(0, 256) ?? '';
    if (workspace?.type === 'cowork') projectType = 'cowork';
  } catch {}
  return {
    sender: {
      kind: 'project',
      projectType,
      projectId: task.projectId,
      taskId: task.taskId,
      chatId: task.chatId,
    },
    chatTitle,
    projectLabel,
  };
}

async function appendTaskResultMessageInMain(input: {
  readonly task: TaskChatRef;
  readonly source: ChatStorage;
  readonly destination: ChatStorage;
  readonly messageId: string;
  readonly text: string;
  readonly timestamp: number;
}): Promise<AppendOutcome> {
  if (!isBotsExperimentEnabled()) return 'missing';
  const agentSent = await resolveTaskResultSenderDisplay(
    input.task,
    input.source,
  );
  const message: PersistedChatMessage = {
    id: input.messageId,
    role: 'user',
    timestamp: input.timestamp,
    blocks: [{ type: 'text', text: input.text }],
    agentSent,
    userMessageSource: 'agent',
  };
  const chatState = await loadChatStateService();
  if (!isBotsExperimentEnabled()) return 'missing';
  return chatState.appendIdleChatDisplayMessage(
    {
      projectId: input.destination.projectId,
      worktreeId: input.destination.worktreeId,
    },
    input.destination.chatId,
    message,
    { canAppend: isBotsExperimentEnabled },
  );
}

const PERSON_WAKE_CHECK_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-bot-proposals',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read, BOT_GRANTS.write],
};

let fallbackProposalStore: BotProposalStore | null = null;
let botDeliveriesStartupUnlocked = false;
let stopBotHealthListener: (() => void) | null = null;

async function savedBotForBrief(botId: string): Promise<BotRecord | null> {
  const { getBotRegistryStore, readBotRegistryLoadState } =
    await import('../bots/store-runtime');
  const record = isBotId(botId)
    ? (
        await readBotRegistryLoadState(getBotRegistryStore(), botId, {
          readOnly: true,
        })
      ).record
    : null;
  if (record === null)
    throw new Error('The Bot registry does not show this Bot.');
  return record.deletedAt === null ? record : null;
}

async function briefChat(
  brief: BotProposalBrief,
): Promise<{ projectId: string; worktreeId: string; chatId: string } | null> {
  const bot = await savedBotForBrief(brief.botId);
  if (bot === null || bot.primaryChatId === null) return null;
  return {
    projectId: projectIdForBotId(bot.botId),
    worktreeId: BOT_PRIMARY_SCOPE_ID,
    chatId: bot.primaryChatId,
  };
}

async function briefSaved(brief: BotProposalBrief): Promise<boolean> {
  const chat = await briefChat(brief);
  if (chat === null) return false;
  const { agentSendHeld } =
    await import('../agent-messaging/send-orchestration');
  return agentSendHeld(chat, brief.ids);
}

const BOT_PROPOSAL_BRIEFS: BotProposalBriefPort = {
  send: async (brief: BotProposalBrief) => {
    if (!isBotsExperimentEnabled())
      throw new Error('Bots are off; the brief cannot be sent.');
    const { dispatchAgentChatSend, isAgentChatSendError } =
      await import('../agent-messaging/send-orchestration');
    const source = {
      projectId: brief.proposer.projectId,
      worktreeId: brief.proposer.worktreeId,
      chatId: brief.proposer.chatId,
    };
    try {
      await dispatchAgentChatSend(
        {
          type: 'bots.send_message',
          botId: brief.botId,
          taskId: 'home',
          chatId: 'primary',
          text: brief.text,
        },
        {
          caller:
            brief.proposer.kind === 'app_advisor'
              ? { kind: 'app_advisor', source }
              : { kind: 'project_root', source },
          fixedIds: brief.ids,
        },
      );
      return 'sent';
    } catch (error) {
      if (isAgentChatSendError(error)) {
        if (error.code === 'unknown_bot') {
          const bot = await savedBotForBrief(brief.botId);
          if (bot !== null && bot.archive?.state !== 'archived') throw error;
        }
        const { isPassingRefusal } =
          await import('../agent-messaging/passing-refusals');
        if (isPassingRefusal(error)) throw error;
        if (await briefSaved(brief).catch(() => true)) throw error;
        logBotsWarn(`A new Bot's brief was refused (${error.code})`, error);
        return 'refused';
      }
      throw error;
    }
  },
  held: async (brief: BotProposalBrief) => {
    if (!isBotsExperimentEnabled())
      throw new Error('Bots are off; the brief cannot be checked.');
    if (!(await briefSaved(brief))) return false;
    const [chat, { unsentMainHostedPrompt }] = await Promise.all([
      briefChat(brief),
      import('../canopy-runtime/daemon-chat-provider-event-route'),
    ]);
    const kept =
      chat &&
      unsentMainHostedPrompt({
        ...chat,
        userMessageId: brief.ids.userMessageId,
      });
    if (kept) throw kept;
    return false;
  },
};

export function getFallbackBotProposalStore(): BotProposalStore {
  return (fallbackProposalStore ??= createBotProposalStore({
    filePath: getBotProposalsFilePath(),
    now: (): Date => new Date(),
    isEnabled: isBotsExperimentEnabled,
    log: logBotsWarn,
  }));
}

const PLAIN_ROUTINES_HOLD_MS = 15_000;
const plainRoutineHolds = new Map<string, () => void>();

export async function answerPlainRoutines(
  request: { botId: BotId; holdId: string; op: 'hold' | 'release' },
  limitMs = PLAIN_ROUTINES_HOLD_MS,
): Promise<boolean> {
  const { botId, holdId, op } = request;
  if (op === 'release') {
    plainRoutineHolds.get(holdId)?.();
    return false;
  }
  const released = new Promise<void>((resolve) => {
    plainRoutineHolds.set(holdId, resolve);
  });
  try {
    const { getAutomationsService } = await import('../automations/service');
    return await new Promise<boolean>((resolve, reject) => {
      getAutomationsService()
        .whileNoElevatedRoutine(botId, async () => {
          resolve(true);
          const limit = setTimeout(
            () => plainRoutineHolds.get(holdId)?.(),
            limitMs,
          );
          await released;
          clearTimeout(limit);
        })
        .then(({ saved }) => resolve(saved), reject)
        .finally(() => plainRoutineHolds.delete(holdId));
    });
  } catch (error) {
    plainRoutineHolds.delete(holdId);
    throw error;
  }
}

let botOwnerHandlerRegistered = false;
let stopOwnerClosedListener: (() => void) | null = null;

interface ArchiveStopsEntry {
  readonly botId: BotId;
  readonly controller: AbortController;
  readonly stops: readonly BotActivityStop[];
  readonly settled: Set<number>;
  timer?: ReturnType<typeof setTimeout>;
  misses: number;
}

const archiveStops = new Map<string, ArchiveStopsEntry>();
const ARCHIVE_STOPS_POST_END_TTL_MS = 60_000;
const ARCHIVE_STOPS_MAX_TTL_MS = 300_000;
const ARCHIVE_STOPS_SETTLE_MISSES = 5;

function settleArchiveStopsLater(entry: ArchiveStopsEntry, ms: number): void {
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => void settleArchiveStops(entry), ms);
  entry.timer.unref?.();
}

async function settleArchiveStops(entry: ArchiveStopsEntry): Promise<void> {
  if (archiveStops.get(entry.botId) === entry) archiveStops.delete(entry.botId);
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  entry.controller.abort();
  const open = entry.stops.flatMap((stop, index) =>
    entry.settled.has(index) ? [] : [{ stop, index }],
  );
  if (open.length === 0) return;
  let record: BotRecord | null = null;
  try {
    ({ record } = await readBotRegistryLoadState(
      getBotRegistryStore(),
      entry.botId,
      { readOnly: true },
    ));
  } catch {
    record = null;
  }
  if (record === null) {
    entry.misses += 1;
    if (entry.misses < ARCHIVE_STOPS_SETTLE_MISSES)
      settleArchiveStopsLater(entry, ARCHIVE_STOPS_POST_END_TTL_MS);
    else logBotsWarn("An interrupted Bot archive's activity stays stopped.");
    return;
  }
  const keep =
    record.deletedAt !== null || botArchiveLifecycle(record) === 'archived';
  for (const { stop, index } of keep ? open : open.reverse()) {
    entry.settled.add(index);
    try {
      await (keep ? stop.commit() : stop.rollback());
    } catch (error) {
      logBotsWarn('An interrupted Bot archive could not be settled.', error);
    }
  }
}

function settleAllArchiveStops(): void {
  for (const entry of [...archiveStops.values()])
    void settleArchiveStops(entry);
}

function ownerFailure(message: string): DaemonPipelineOwnerAnswer {
  return {
    result: {
      status: 'failure',
      failureReason: null,
      message,
      outputs: {},
    },
  };
}

function ownerOk(
  value: Extract<
    DaemonPipelineOwnerAnswer['result'],
    { status: 'owner' }
  >['value'],
): DaemonPipelineOwnerAnswer {
  return { result: { status: 'owner', value } };
}

const BOTS_DISABLED_OWNER_MESSAGE =
  'Bots are unavailable while the experiment is off.';
const OWNER_REQUEST_CANCELLED_MESSAGE = 'Desktop owner request was cancelled.';

const botsOffFor = (projectId: string): boolean =>
  projectId !== APP_ADVISOR_PROJECT_ID && !isBotsExperimentEnabled();

export interface DaemonBotTurnOwner {
  readonly context: (
    turn: BotTurnContextRequest,
  ) => Promise<BotTurnContext | BotTurnRefusal>;
  readonly join: (
    turn: BotTurnJoinRequest,
  ) => Promise<{ joinKey: string | null }>;
  readonly session: (chat: {
    readonly projectId: string;
    readonly chatId: string;
    readonly providerSessionId: string;
  }) => Promise<void>;
  readonly checkTool: (
    request: Extract<
      WorkerPipelineOwnerRequest,
      { readonly action: 'owner.bots.turnToolCheck' }
    >,
  ) => Promise<string | null>;
  readonly checkHarness: (
    request: Extract<
      WorkerPipelineOwnerRequest,
      { readonly action: 'owner.bots.turnHarnessCheck' }
    >,
  ) => Promise<string | null>;
}

let botTurnOwner: DaemonBotTurnOwner | undefined;

export function provideDaemonBotTurnOwner(owner: DaemonBotTurnOwner): void {
  botTurnOwner = owner;
}

const BOT_TURNS_NOT_READY_MESSAGE =
  'The app is still starting, so it cannot help this Bot yet.';

const botOwnerHandler = async (
  envelope: WorkerPipelineHostRequest,
  signal?: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> => {
  const req = envelope.request;
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort();
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  const deadlineMs =
    typeof envelope.deadlineAt === 'string'
      ? Date.parse(envelope.deadlineAt)
      : Number.NaN;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  if (Number.isFinite(deadlineMs)) {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      controller.abort();
    } else {
      deadlineTimer = setTimeout(() => controller.abort(), remaining);
      deadlineTimer.unref?.();
    }
  }
  const requestSignal = controller.signal;
  try {
    switch (req.action) {
      case 'owner.bots.provisionPrimary': {
        const { provisionBotPrimary } =
          await import('../bots/primary-provisioning');
        await provisionBotPrimary(req.botId);
        return ownerOk({ kind: 'bots.provisionPrimary' });
      }
      case 'owner.bots.approvalsChanged':
        emitBotApprovalsChanged(req.chat);
        return ownerOk({ kind: 'bots.approvalsChanged' });
      case 'owner.bots.turnSession': {
        if (!botTurnOwner) return ownerFailure(BOT_TURNS_NOT_READY_MESSAGE);
        await botTurnOwner.session({
          projectId: req.chat.projectId,
          chatId: req.chat.chatId,
          providerSessionId: req.providerSessionId,
        });
        return ownerOk({ kind: 'bots.turnSession' });
      }
      case 'owner.bots.workChanged': {
        const { applyDaemonBotWorkNotice } =
          await import('../bots/daemon-work-notice');
        applyDaemonBotWorkNotice(req.botId, req.change);
        return ownerOk({ kind: 'bots.workChanged' });
      }
      case 'owner.bots.turnToolCheck': {
        if (!botTurnOwner) return ownerFailure(BOT_TURNS_NOT_READY_MESSAGE);
        const refusal = await botTurnOwner.checkTool(req);
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        return ownerOk({ kind: 'bots.turnToolCheck', refusal });
      }
      case 'owner.bots.turnHarnessCheck': {
        if (!botTurnOwner) return ownerFailure(BOT_TURNS_NOT_READY_MESSAGE);
        const refusal = await botTurnOwner.checkHarness(req);
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        return ownerOk({ kind: 'bots.turnHarnessCheck', refusal });
      }
      case 'owner.bots.outsideAgentTurn': {
        const { answerOutsideAgentTurn } =
          await import('../canopy-runtime/outside-agent-sends');
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        return ownerOk({
          kind: 'bots.outsideAgentTurn',
          ...answerOutsideAgentTurn(req),
        });
      }
      case 'owner.bots.toolFacts': {
        if (botsOffFor(req.chat.projectId))
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { readBotToolFacts } = await import('../bots/tool-mode-facts');
        const facts = await readBotToolFacts(req.chat, req.turn);
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        return ownerOk({ kind: 'bots.toolFacts', facts });
      }
      case 'owner.bots.turnContext': {
        if (botsOffFor(req.turn.chat.projectId))
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        if (!botTurnOwner) return ownerFailure(BOT_TURNS_NOT_READY_MESSAGE);
        const context = await ('joins' in req.turn
          ? botTurnOwner.join(req.turn)
          : botTurnOwner.context(req.turn));
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        return ownerOk({ kind: 'bots.turnContext', context });
      }
      case 'owner.bots.readPrimary': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const primary = readBotPrimary(req.botId);
        return ownerOk({
          kind: 'bots.readPrimary',
          primary:
            primary === null
              ? null
              : {
                  projectId: primary.projectId,
                  worktreeId: primary.scopeId,
                  chatId: primary.chatId,
                },
        });
      }
      case 'owner.bots.deliverWatcherMessage': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        if (
          (req.message.watcherFired?.kind === BOT_DECISION_WATCHER_KIND &&
            !isBotDecisionsEnabled()) ||
          (req.message.watcherFired?.kind === BOT_CHECK_IN_WATCHER_KIND &&
            (await isCheckInHeldByEgress(req.message)))
        )
          return ownerOk({
            kind: 'bots.deliverWatcherMessage',
            outcome: 'parent_gone',
          });
        const { deliverGeneratedWatcherMessageToChat } =
          await import('../services/watcher-chat-delivery');
        let outcome;
        try {
          outcome = await deliverGeneratedWatcherMessageToChat(req.message, {
            canDeliver: isBotsExperimentEnabled,
          });
        } catch (error) {
          const { heldWatcherOwnerFailure } =
            await import('../app-advisor/hosted-bot-watcher');
          const held = heldWatcherOwnerFailure(error);
          if (held) return { result: held };
          throw error;
        }
        recordDeliveredCheckIn(req.message, outcome);
        return ownerOk({ kind: 'bots.deliverWatcherMessage', outcome });
      }
      case 'owner.bots.proposerProjects': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const projects = await readProposerAuthorizedProjects(req.proposer);
        return ownerOk({ kind: 'bots.proposerProjects', projects });
      }
      case 'owner.bots.chatTurn.check': {
        if (!isBotsExperimentEnabled())
          return ownerOk({ kind: 'bots.chatTurn.check', access: 'unknown' });
        const { botChatTurnAccess } =
          await import('../bots/bot-chat-turn-access');
        const access = await botChatTurnAccess(req.chat);
        return ownerOk({ kind: 'bots.chatTurn.check', access });
      }
      case 'owner.bots.sharedUpdates.seen': {
        const { getMainSharedBotUpdateChecker } =
          await import('../bots/share/main-bot-update');
        const seen = await getMainSharedBotUpdateChecker().seen(
          req.botId,
          req.contentHash,
        );
        return ownerOk({
          kind: 'bots.sharedUpdates.seen',
          installedContentHash: seen?.installedContentHash ?? null,
        });
      }
      case 'owner.bots.sharedUpdates.review': {
        const { reviewSharedBotUpdateForDaemon } =
          await import('../bots/share/main-bot-update');
        return ownerOk({
          kind: 'bots.sharedUpdates.review',
          ...(await reviewSharedBotUpdateForDaemon(req.botId)),
        });
      }
      case 'owner.bots.sharedUpdates.apply': {
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        const { applySharedBotUpdateForDaemon } =
          await import('../bots/share/main-bot-update');
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        return ownerOk({
          kind: 'bots.sharedUpdates.apply',
          ...(await applySharedBotUpdateForDaemon(
            req.botId,
            req.expectedLatestContentHash,
            requestSignal,
          )),
        });
      }
      case 'owner.bots.heldTasks.list': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { listWaitingHeldTasks } = await import('../bots/bot-work-limit');
        const tasks = await listWaitingHeldTasks();
        return ownerOk({
          kind: 'bots.heldTasks.list',
          tasks: tasks.map((task) => ({
            botId: task.botId,
            projectId: task.projectId,
            taskId: task.taskId,
            workAtOnce: normalizeBotWorkAtOnce(task.workAtOnce),
            ...(task.firstMessage === undefined
              ? {}
              : { firstMessage: task.firstMessage }),
          })),
        });
      }
      case 'owner.bots.routineUndo.canResume': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { canResumeRoutineForDaemon } =
          await import('../automations/routine-change-undo');
        return ownerOk({
          kind: 'bots.routineUndo.canResume',
          state: await canResumeRoutineForDaemon(req.botId, req.routineId),
        });
      }
      case 'owner.bots.routineUndo.restore': {
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { restoreRoutineForDaemon } =
          await import('../automations/routine-change-undo');
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        const entry =
          req.entry.undo.kind !== 'update'
            ? { ...req.entry, undo: req.entry.undo }
            : {
                ...req.entry,
                undo: {
                  ...req.entry.undo,
                  before: {
                    ...(req.entry.undo.before.name !== undefined
                      ? { name: req.entry.undo.before.name }
                      : {}),
                    ...(req.entry.undo.before.enabled !== undefined
                      ? { enabled: req.entry.undo.before.enabled }
                      : {}),
                    ...(req.entry.undo.before.schedule !== undefined
                      ? {
                          schedule: Object.fromEntries(
                            Object.entries(req.entry.undo.before.schedule),
                          ),
                        }
                      : {}),
                    ...(req.entry.undo.before.action !== undefined
                      ? {
                          action: Object.fromEntries(
                            Object.entries(req.entry.undo.before.action),
                          ),
                        }
                      : {}),
                  },
                },
              };
        return ownerOk({
          kind: 'bots.routineUndo.restore',
          outcome: await restoreRoutineForDaemon(entry, requestSignal),
        });
      }
      case 'owner.bots.shareImport.resolvePlugins': {
        const { resolveSharedBotPluginsCacheOnly } =
          await import('../bots/share/main-bot-share-import');
        const plugins = await resolveSharedBotPluginsCacheOnly(req.refs);
        return ownerOk({
          kind: 'bots.shareImport.resolvePlugins',
          plugins:
            plugins === null
              ? null
              : {
                  missingRefs: [...plugins.missingRefs],
                  uninstallableRefs: [...plugins.uninstallableRefs],
                  present: [...plugins.present],
                },
        });
      }
      case 'owner.bots.shareImport.recordSharedRefs': {
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        const { recordSharedPluginRefs } =
          await import('../plugins/plugin-service');
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        await recordSharedPluginRefs(req.refs);
        return ownerOk({ kind: 'bots.shareImport.recordSharedRefs' });
      }
      case 'owner.bots.shareImport.installPlugins': {
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        const { installSharedBotPlugins } =
          await import('../bots/share/main-bot-share-import');
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        const outcomes = await installSharedBotPlugins(req.refs, requestSignal);
        return ownerOk({
          kind: 'bots.shareImport.installPlugins',
          outcomes: [...outcomes],
        });
      }
      case 'owner.bots.shareImport.createRoutine': {
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        const { createSharedBotRoutineFromWire } =
          await import('../bots/share/main-bot-share-import');
        if (requestSignal.aborted)
          return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
        return ownerOk({
          kind: 'bots.shareImport.createRoutine',
          outcome: await createSharedBotRoutineFromWire(
            req.request,
            req.key,
            requestSignal,
          ),
        });
      }
      case 'owner.bots.shareImport.workflow': {
        const { sharedWorkflowStores } =
          await import('../bots/share/main-bot-share-import');
        switch (req.call.op) {
          case 'hasRoutine':
            return ownerOk({
              kind: 'bots.shareImport.workflow',
              result: {
                op: 'hasRoutine',
                exists: await sharedWorkflowStores.hasRoutine(req.call.key),
              },
            });
          case 'readPipeline': {
            const pipeline = await sharedWorkflowStores.readPipeline(
              req.call.pipelineId,
            );
            return ownerOk({
              kind: 'bots.shareImport.workflow',
              result: {
                op: 'readPipeline',
                pipeline:
                  pipeline === null
                    ? null
                    : {
                        ...(pipeline.rawContent === undefined
                          ? {}
                          : { rawContent: pipeline.rawContent }),
                        ...(pipeline.owner === undefined
                          ? {}
                          : { owner: pipeline.owner }),
                      },
              },
            });
          }
          case 'savePipeline':
            if (requestSignal.aborted)
              return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
            await sharedWorkflowStores.savePipeline({
              pipelineId: req.call.pipelineId,
              name: req.call.name,
              rawContent: req.call.rawContent,
            });
            return ownerOk({
              kind: 'bots.shareImport.workflow',
              result: { op: 'savePipeline' },
            });
          case 'claimPipeline':
            if (requestSignal.aborted)
              return ownerFailure(OWNER_REQUEST_CANCELLED_MESSAGE);
            await sharedWorkflowStores.claimPipeline(
              req.call.key,
              req.call.pipelineId,
            );
            return ownerOk({
              kind: 'bots.shareImport.workflow',
              result: { op: 'claimPipeline' },
            });
          default:
            return ownerFailure('Unsupported workflow routine request.');
        }
      }
      case 'owner.bots.share.account': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { sharedBotShareAccountKey } =
          await import('../bots/share/main-bot-update');
        return ownerOk({
          kind: 'bots.share.account',
          accountKey: await sharedBotShareAccountKey(),
        });
      }
      case 'owner.bots.share.read': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { readSharedBotShareForDaemon } =
          await import('../bots/share/main-bot-update');
        const read = await readSharedBotShareForDaemon(req.botId, req.source);
        if (read === null)
          return ownerFailure('This Bot was not added from that share.');
        return ownerOk({ kind: 'bots.share.read', read });
      }
      case 'owner.bots.readChatArchived': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const archived = await readMainChatArchived(req.proposer);
        return ownerOk({ kind: 'bots.readChatArchived', archived });
      }
      case 'owner.bots.wakeCheck.read': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { getAutomationsService } =
          await import('../automations/service');
        const automations = getAutomationsService();
        if (req.botId !== undefined) {
          const routine = await automations.readBotWakeCheckRoutine(
            req.automationId,
            req.botId,
          );
          return ownerOk({
            kind: 'bots.wakeCheck.read',
            routine,
            cardRoutine:
              routine === null
                ? null
                : { name: routine.name, ifCommand: routine.ifCommand },
          });
        }
        const activity =
          await automations.findActivityForBackgroundAuthorization(
            req.automationId,
          );
        return ownerOk({
          kind: 'bots.wakeCheck.read',
          routine: null,
          cardRoutine:
            activity === undefined
              ? null
              : {
                  name: activity.name,
                  ifCommand: activity.ifCommand?.trim()
                    ? activity.ifCommand
                    : null,
                },
        });
      }
      case 'owner.bots.browserProfile.read': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { readNamedBrowserProfileForBot } =
          await import('../browser/bot-browser-profile-setting');
        return ownerOk({
          kind: 'bots.browserProfile.read',
          profile: await readNamedBrowserProfileForBot(req.profileId),
        });
      }
      case 'owner.bots.browserProfile.create': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const { browserProfileCreateRefusal, createNamedBrowserProfileForBot } =
          await import('../browser/bot-browser-profile-setting');
        try {
          return ownerOk({
            kind: 'bots.browserProfile.create',
            profile: await createNamedBrowserProfileForBot(
              req.operationId,
              req.displayName,
            ),
            refused: null,
          });
        } catch (error) {
          const refused = browserProfileCreateRefusal(error);
          if (refused === null) throw error;
          return ownerOk({
            kind: 'bots.browserProfile.create',
            profile: null,
            refused,
          });
        }
      }
      case 'owner.bots.wakeCheck.write': {
        const { getAutomationsService } =
          await import('../automations/service');
        const { getDesktopCanopyRuntime } =
          await import('../canopy-runtime/desktop-runtime-access');
        let botRevision: number | null = null;
        try {
          const outcome = await getAutomationsService().writeBotWakeCheck(
            req.change,
            async () => {
              if (!isBotsExperimentEnabled()) {
                throw new BotProposalError('experiment_off');
              }
              const { bot } = await getDesktopCanopyRuntime().query(
                'core.bots.get',
                { botId: req.change.botId },
                { caller: PERSON_WAKE_CHECK_CALLER },
              );
              if (botArchiveLifecycle(bot) !== 'active') {
                throw new BotProposalError('unknown_bot');
              }
              botRevision = bot.revision;
            },
          );
          return ownerOk({
            kind: 'bots.wakeCheck.write',
            outcome,
            botRevision,
          });
        } catch (error) {
          const mappedOutcome:
            | 'experiment_off'
            | 'unknown_bot'
            | 'storage_failed' = (() => {
            if (
              error instanceof BotProposalError &&
              (error.reason === 'experiment_off' ||
                error.reason === 'unknown_bot' ||
                error.reason === 'storage_failed')
            ) {
              return error.reason;
            }
            if (error instanceof CanopyOperationError) {
              const details: unknown = error.payload.details;
              const reason =
                typeof details === 'object' &&
                details !== null &&
                'reason' in details
                  ? details.reason
                  : undefined;
              if (reason === 'experiment_off' || reason === 'unknown_bot') {
                return reason;
              }
            }
            return 'storage_failed';
          })();
          return ownerOk({
            kind: 'bots.wakeCheck.write',
            outcome: mappedOutcome,
            botRevision: null,
          });
        }
      }
      case 'owner.bots.taskResult.readTurn': {
        if (!isBotsExperimentEnabled()) {
          return ownerOk({ kind: 'bots.taskResult.readTurn', turn: null });
        }
        throw chatStateConstructionRefusal();
      }
      case 'owner.bots.taskResult.readReplyText': {
        if (!isBotsExperimentEnabled()) {
          return ownerOk({ kind: 'bots.taskResult.readReplyText', text: '' });
        }
        throw chatStateConstructionRefusal();
      }
      case 'owner.bots.taskResult.append': {
        if (!isBotsExperimentEnabled()) {
          return ownerOk({
            kind: 'bots.taskResult.append',
            outcome: 'missing',
          });
        }
        const outcome = await appendTaskResultMessageInMain({
          task: req.task,
          source: req.source,
          destination: req.destination,
          messageId: req.messageId,
          text: req.text,
          timestamp: req.timestamp,
        });
        return ownerOk({ kind: 'bots.taskResult.append', outcome });
      }
      case 'owner.bots.instructions.read': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        try {
          const loaded = await readBotInstructions(req.botId);
          return ownerOk({
            kind: 'bots.instructions.read',
            outcome: {
              kind: 'loaded',
              content: loaded.content,
              revision: loaded.revision,
            },
          });
        } catch (error) {
          if (error instanceof UnsupportedInstructionLayoutError) {
            return ownerOk({
              kind: 'bots.instructions.read',
              outcome: { kind: 'unsupported_layout' },
            });
          }
          if (
            error instanceof BotHomeUnavailableError ||
            (error instanceof BotRegistryError &&
              error.reason === 'unknown_bot')
          ) {
            return ownerOk({
              kind: 'bots.instructions.read',
              outcome: { kind: 'unknown_bot' },
            });
          }
          throw error;
        }
      }
      case 'owner.bots.instructions.save': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        try {
          const revision = await saveBotInstructions(req.botId, {
            content: req.content,
            revision: req.revision,
          });
          return ownerOk({
            kind: 'bots.instructions.save',
            outcome: { kind: 'saved', revision },
          });
        } catch (error) {
          if (
            error instanceof BotInstructionsConflictError ||
            error instanceof OrchestratorInstructionsConflictError ||
            (error instanceof Error &&
              (error.name === 'InstructionsChangedError' ||
                error.constructor?.name === 'InstructionsChangedError'))
          ) {
            return ownerOk({
              kind: 'bots.instructions.save',
              outcome: { kind: 'conflict' },
            });
          }
          if (error instanceof UnsupportedInstructionLayoutError) {
            return ownerOk({
              kind: 'bots.instructions.save',
              outcome: { kind: 'unsupported_layout' },
            });
          }
          if (
            error instanceof BotHomeUnavailableError ||
            (error instanceof BotRegistryError &&
              error.reason === 'unknown_bot')
          ) {
            return ownerOk({
              kind: 'bots.instructions.save',
              outcome: { kind: 'unknown_bot' },
            });
          }
          throw error;
        }
      }
      case 'owner.bots.instructions.markChanged': {
        if (!isBotsExperimentEnabled()) {
          return ownerOk({ kind: 'bots.instructions.markChanged' });
        }
        await markBotSessionsChangedInMain(req.botId);
        return ownerOk({ kind: 'bots.instructions.markChanged' });
      }
      case 'owner.bots.memory.checkAdmission':
        return ownerOk({
          kind: 'bots.memory.checkAdmission',
          admitted: isCurrentBotsGateGeneration(req.generation),
        });
      case 'owner.bots.proposal.checkAdmission': {
        if (!isBotsExperimentEnabled()) {
          return ownerOk({
            kind: 'bots.proposal.checkAdmission',
            admitted: false,
            errorCode: 'unsupported_action',
            errorMessage: 'Bots are unavailable.',
          });
        }
        const admission = activeProposalAdmissions.get(req.admissionToken);
        if (!admission) {
          return ownerOk({
            kind: 'bots.proposal.checkAdmission',
            admitted: false,
            errorCode: 'advisor_access_disabled',
            errorMessage: 'Bot access could not be checked.',
          });
        }
        try {
          admission.assertCurrent?.();
          if (admission.signal?.aborted === true) {
            return ownerOk({
              kind: 'bots.proposal.checkAdmission',
              admitted: false,
              errorCode: 'turn_stopped',
              errorMessage:
                'The turn stopped before this Bot change was saved, so nothing changed.',
            });
          }
          return ownerOk({
            kind: 'bots.proposal.checkAdmission',
            admitted: true,
          });
        } catch (error) {
          return ownerOk({
            kind: 'bots.proposal.checkAdmission',
            admitted: false,
            errorCode:
              error instanceof DiscoveryError
                ? error.code
                : 'advisor_access_disabled',
            errorMessage:
              error instanceof DiscoveryError
                ? error.message
                : 'Bot access could not be checked.',
          });
        }
      }
      case 'owner.bots.proposal.isUnattendedTurn': {
        if (!isBotsExperimentEnabled()) {
          return ownerOk({
            kind: 'bots.proposal.isUnattendedTurn',
            unattended: true,
          });
        }
        const { isRunningAutomationTurn } =
          await import('../automations/schedule-mutation-policy');
        const unattended = await isRunningAutomationTurn(req.proposer);
        return ownerOk({
          kind: 'bots.proposal.isUnattendedTurn',
          unattended,
        });
      }
      case 'owner.bots.proposal.botRunsElevatedRoutine': {
        if (!isBotsExperimentEnabled()) {
          return ownerOk({
            kind: 'bots.proposal.botRunsElevatedRoutine',
            elevated: true,
          });
        }
        const { getAutomationsService } =
          await import('../automations/service');
        const elevated = await getAutomationsService().botRunsElevatedRoutine(
          req.botId,
        );
        return ownerOk({
          kind: 'bots.proposal.botRunsElevatedRoutine',
          elevated,
        });
      }
      case 'owner.bots.proposal.plainRoutines': {
        return ownerOk({
          kind: 'bots.proposal.plainRoutines',
          held:
            (req.op === 'release' || isBotsExperimentEnabled()) &&
            (await answerPlainRoutines(req)),
        });
      }
      case 'owner.bots.proposal.brief.send': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const outcome = await BOT_PROPOSAL_BRIEFS.send(req.brief);
        return ownerOk({ kind: 'bots.proposal.brief.send', outcome });
      }
      case 'owner.bots.proposal.brief.held': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const held = await BOT_PROPOSAL_BRIEFS.held(req.brief);
        return ownerOk({ kind: 'bots.proposal.brief.held', held });
      }
      case 'owner.bots.archive.stops': {
        const done = (count = 0): DaemonPipelineOwnerAnswer =>
          ownerOk({ kind: 'bots.archive.stops', count });
        if (req.step === 'begin') {
          if (!isBotsExperimentEnabled())
            return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
          const previous = archiveStops.get(req.botId);
          if (previous) await settleArchiveStops(previous);
          const { beginBotActivityStops } =
            await import('../bots/archive-host');
          const controller = new AbortController();
          const stops = beginBotActivityStops(
            { botId: req.botId, projectId: projectIdForBotId(req.botId) },
            controller.signal,
            req.refuseRunningTurns === undefined
              ? {}
              : { refuseRunningTurns: req.refuseRunningTurns },
          );
          const entry: ArchiveStopsEntry = {
            botId: req.botId,
            controller,
            stops,
            settled: new Set(),
            misses: 0,
          };
          archiveStops.set(req.botId, entry);
          settleArchiveStopsLater(entry, ARCHIVE_STOPS_MAX_TTL_MS);
          return done();
        }
        const entry = archiveStops.get(req.botId);
        if (req.step === 'end') {
          if (entry) {
            entry.controller.abort();
            settleArchiveStopsLater(entry, ARCHIVE_STOPS_POST_END_TTL_MS);
          }
          return done();
        }
        const stop = entry?.stops[req.index];
        if (req.step === 'commit' || req.step === 'rollback')
          entry?.settled.add(req.index);
        if (req.step === 'rollback') {
          await stop?.rollback();
          return done();
        }
        if (!stop) return ownerFailure('No archive stop found for this Bot.');
        if (req.step === 'count') return done(await stop.count());
        await (req.step === 'stop' ? stop.stop() : stop.commit());
        return done();
      }
      case 'owner.bots.delete.host': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const host = (await import('../bots/deletion-host'))
          .MAIN_BOT_DELETION_HOST;
        const projectId = projectIdForBotId(req.botId);
        const done = (
          value: boolean | number | readonly string[] | null = null,
        ): DaemonPipelineOwnerAnswer =>
          ownerOk({
            kind: 'bots.delete.host',
            value:
              typeof value === 'object' && value !== null
                ? Array.from(value)
                : value,
          });
        switch (req.call) {
          case 'hasRunningTurns':
            return done(await host.hasRunningTurns(projectId));
          case 'listTasks':
            return done(await host.listTasks(projectId));
          case 'archiveTask':
            if (req.entryId === undefined)
              return ownerFailure('A Task to archive is required.');
            await host.archiveTask(projectId, req.entryId);
            return done();
          case 'markSchedulesDeleted':
            if (req.reason === undefined)
              return ownerFailure('A reason is required.');
            return done(await host.markSchedulesDeleted(req.botId, req.reason));
          case 'clearSchedulesDeletedReason':
            await host.clearSchedulesDeletedReason(req.botId);
            return done();
          case 'countArchivedEntries':
            return done(await host.countArchivedEntries(projectId));
          case 'retentionDays':
            return done(await host.retentionDays(projectId));
          case 'removeBotFiles':
            await host.removeBotFiles(req.botId);
            return done();
          case 'takeDeleteAcceptance':
            return done(await host.share.takeDeleteAcceptance(req.botId));
          case 'stopForDelete': {
            if (req.acceptUnreadable === undefined)
              return ownerFailure(
                'Whether to accept an unreadable share is required.',
              );
            const stopped = await host.share.stopForDelete(
              req.botId,
              req.acceptUnreadable,
            );
            return ownerOk({
              kind: 'bots.delete.host',
              value: stopped.ok
                ? { ok: true }
                : {
                    ok: false,
                    reason: stopped.reason,
                    message:
                      stopped.message.slice(0, 2_000) ||
                      'Sharing couldn’t be stopped.',
                  },
            });
          }
        }
        return ownerFailure('Unsupported Bot deletion step.');
      }
      case 'owner.bots.legacyMigration.readTaskRowState': {
        try {
          const { readWorkEntryRegistryRowState } =
            await import('./cowork-work-entries');
          const state = await readWorkEntryRegistryRowState(
            APP_ADVISOR_PROJECT_ID,
            req.taskId,
          );
          return ownerOk({
            kind: 'bots.legacyMigration.readTaskRowState',
            state,
          });
        } catch {
          return ownerOk({
            kind: 'bots.legacyMigration.readTaskRowState',
            state: 'unreadable',
          });
        }
      }
      case 'owner.bots.legacyMigration.checkTaskRemovable': {
        try {
          const { assertWorktreeCanBeRemoved } =
            await import('@canopy/core-runtime/node/agent/session');
          assertWorktreeCanBeRemoved(APP_ADVISOR_PROJECT_ID, req.taskId);
          return ownerOk({
            kind: 'bots.legacyMigration.checkTaskRemovable',
            removable: true,
          });
        } catch {
          return ownerOk({
            kind: 'bots.legacyMigration.checkTaskRemovable',
            removable: false,
          });
        }
      }
      case 'owner.bots.legacyMigration.readArchivedTask': {
        try {
          const { readArchivedContainerManifestIncludingExpired } =
            await import('./archived-containers');
          const manifest = await readArchivedContainerManifestIncludingExpired(
            APP_ADVISOR_PROJECT_ID,
            req.taskId,
          );
          return ownerOk({
            kind: 'bots.legacyMigration.readArchivedTask',
            outcome:
              manifest.kind === 'work-entry'
                ? {
                    kind: 'found',
                    archivedAt: manifest.archivedAt,
                    ...(manifest.lockedAt === undefined
                      ? {}
                      : { lockedAt: manifest.lockedAt }),
                  }
                : { kind: 'none' },
          });
        } catch (error) {
          if (isErrnoException(error) && error.code === 'ENOENT') {
            return ownerOk({
              kind: 'bots.legacyMigration.readArchivedTask',
              outcome: { kind: 'none' },
            });
          }
          return ownerOk({
            kind: 'bots.legacyMigration.readArchivedTask',
            outcome: { kind: 'unreadable' },
          });
        }
      }
      case 'owner.bots.legacyMigration.ensurePrimary': {
        const [{ ensureBotPrimaryReady }, { captureLocalBotEffectAdmission }] =
          await Promise.all([
            import('../bots/primary-provisioning'),
            import('../bots/bot-effect-admission'),
          ]);
        await ensureBotPrimaryReady(
          req.botId,
          captureLocalBotEffectAdmission(req.botId),
        );
        return ownerOk({ kind: 'bots.legacyMigration.ensurePrimary' });
      }
      case 'owner.bots.legacyMigration.archiveWorkEntry': {
        const { archiveWorkEntry } = await import('./work-entry-archive');
        const { assertWorktreeCanBeRemoved } =
          await import('@canopy/core-runtime/node/agent/session');
        let refusal: 'experiment_off' | 'task_busy' | 'bot_inactive' | null =
          null;
        try {
          await archiveWorkEntry({
            workspaceId: APP_ADVISOR_PROJECT_ID,
            entryId: req.taskId,
            lockAfterArchive: true,
            admit: async () => {
              if (!isBotsExperimentEnabled()) {
                refusal = 'experiment_off';
                throw new Error(refusal);
              }
              try {
                assertWorktreeCanBeRemoved(APP_ADVISOR_PROJECT_ID, req.taskId);
              } catch {
                refusal = 'task_busy';
                throw new Error(refusal);
              }
              const { record } = await readBotRegistryLoadState(
                getBotRegistryStore(),
                req.botId,
                { readOnly: true },
              );
              const active =
                record !== null &&
                record !== undefined &&
                record.deletedAt === null &&
                record.archive === undefined;
              if (!active) {
                refusal = 'bot_inactive';
                throw new Error(refusal);
              }
            },
          });
          return ownerOk({
            kind: 'bots.legacyMigration.archiveWorkEntry',
            outcome: { kind: 'archived' },
          });
        } catch {
          return ownerOk({
            kind: 'bots.legacyMigration.archiveWorkEntry',
            outcome: {
              kind: 'failed',
              ...(refusal === null ? {} : { refusal }),
            },
          });
        }
      }
      default:
        return ownerFailure('Unsupported Bot owner request.');
    }
  } catch (error) {
    logBotsWarn(`Failed Bot owner request ${req.action}.`, error);
    return ownerFailure(`Failed Bot owner request ${req.action}.`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  }
};

async function openOwnerSettlement(): Promise<void> {
  await getOwnerClient().catch(() => undefined);
  await ensureDaemonPipelineOwnerSettlement();
}

function settleOwner(): void {
  void openOwnerSettlement().catch((error: unknown) => {
    if (isPreSendDaemonUnavailable(error)) notePreSendFallback(error);
  });
}

function startBotOwnerDeliveryConnection(): void {
  if (!isBotsExperimentEnabled() || !botDeliveriesStartupUnlocked) return;
  if (selectDaemonBotsRoute()) settleOwner();
}

export function notifyBotDeliveriesStartupUnlocked(): void {
  if (botDeliveriesStartupUnlocked) return;
  botDeliveriesStartupUnlocked = true;
  startBotOwnerDeliveryConnection();
}

async function isCheckInHeldByEgress(message: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<boolean> {
  const { readTabHoldsEgress } = await import('../bots/bot-mode-origins');
  return readTabHoldsEgress({
    projectId: message.projectId,
    worktreeId: message.worktreeId,
    chatId: message.chatId,
  });
}

const CHECK_IN_RECORDED_DELAY_MS = 2_000;

function recordDeliveredCheckIn(
  message: {
    readonly projectId: string;
    readonly text: string;
    readonly watcherFired?: { readonly kind: string };
  },
  outcome: string,
): void {
  if (message.watcherFired?.kind !== BOT_CHECK_IN_WATCHER_KIND) return;
  if (outcome !== 'submitted' && outcome !== 'already_delivered') return;
  setTimeout(notifyBotWorkWritten, CHECK_IN_RECORDED_DELAY_MS).unref();
  if (outcome !== 'submitted') return;
  const botId = botIdForProjectId(message.projectId);
  if (botId === null) return;
  recordBotCheckInSend(botId, checkInDueCount(message));
}

export const daemonBotOwnerHandlerForTests = botOwnerHandler;

export function registerDaemonBotOwnerHandler(): void {
  ensureLabsGateSyncSubscribed();
  if (isBotsExperimentEnabled()) {
    void syncBotsGateForDaemon(true);
  } else {
    void syncBotsGateDisabledIfFileExists();
  }
  if (!botOwnerHandlerRegistered) {
    setDaemonPipelineOwnerScopeHandler('core:bots', botOwnerHandler);
    stopOwnerClosedListener = onDaemonPipelineOwnerClosed(
      settleAllArchiveStops,
    );
    botOwnerHandlerRegistered = true;
  }
  stopBotHealthListener ??= getElectronDaemonHealth().onStatusChanged(
    (status) => {
      if (!isBotsExperimentEnabled() || !botDeliveriesStartupUnlocked) return;
      if (status.state !== 'ok') return;
      ownerClaimUnsupported = false;
      if (!selectDaemonBotsRoute()) return;
      settleOwner();
      for (const resume of [...pendingWorkReads]) resume();
    },
  );
  if (botDeliveriesStartupUnlocked) {
    startBotOwnerDeliveryConnection();
  }
}

export function disposeDaemonBotsRoute(): Promise<void> {
  routeLifetime.abort();
  for (const resume of [...pendingWorkReads]) resume();
  botEventListeners.clear();
  stopSharedBotEvents();
  stopLabsGateSync?.();
  stopLabsGateSync = null;
  stopBotHealthListener?.();
  stopBotHealthListener = null;
  activeProposalAdmissions.clear();
  if (botOwnerHandlerRegistered) {
    setDaemonPipelineOwnerScopeHandler('core:bots', null);
    stopOwnerClosedListener?.();
    stopOwnerClosedListener = null;
    botOwnerHandlerRegistered = false;
  }
  return Promise.resolve();
}

async function getReadyOwnerClient(): Promise<ElectronDaemonOwnerClient> {
  registerDaemonBotOwnerHandler();
  await ensureDaemonPipelineOwnerSettlement();
  return getOwnerClient();
}

const OWNER_ACQUIRERS: ReadonlySet<unknown> = new Set([
  getOwnerClient,
  getReadyOwnerClient,
]);

interface DaemonBotsClientShape {
  readonly signal: AbortSignal;
  readonly manifest: {
    has(kind: 'operations', name: string): boolean;
    readonly schemaRevisions?: ReadonlyMap<string, number>;
  };
}

function lostConnection(client: DaemonBotsClientShape): boolean {
  if (!client.signal.aborted || routeLifetime.signal.aborted) return false;
  getElectronDaemonHealth().noteFallback('bots', 'connection_lost');
  return true;
}

function noteDaemonOutage(
  client: DaemonBotsClientShape,
  error: unknown,
): boolean {
  if (lostConnection(client)) return true;
  if (!isPreSendDaemonUnavailable(error)) return false;
  notePreSendFallback(error);
  return true;
}

export function botsDaemonUnavailable(): Promise<never> {
  return Promise.reject(
    botsStorageUnavailable('Bots isn’t available right now. Try again.'),
  );
}

async function openDaemonBotsClient<Client extends DaemonBotsClientShape>(
  acquireClient: () => Promise<Client>,
  operation: string,
): Promise<Client | null> {
  if (!isDaemonBotsHost() || getElectronDaemonHealth().isLatched()) return null;
  ensureLabsGateSyncSubscribed();
  let client: Client;
  try {
    if (ownerClaimUnsupported && OWNER_ACQUIRERS.has(acquireClient)) {
      await getOwnerClient();
      ownerClaimUnsupported = false;
    }
    client = await acquireClient();
  } catch (error) {
    if (!isPreSendDaemonUnavailable(error)) throw toOperationError(error);
    notePreSendFallback(error);
    return null;
  }
  return client.manifest.has('operations', operation) ? client : null;
}

async function runDaemonRead<Client extends DaemonBotsClientShape, Result>(
  acquireClient: () => Promise<Client>,
  operation: string,
  invoke: (client: Client) => Promise<Result>,
  onUnavailable: () => Promise<Result> = botsDaemonUnavailable,
): Promise<Result> {
  const client = await openDaemonBotsClient(acquireClient, operation);
  if (
    client === null ||
    !(await syncBotsGateForDaemon(isBotsExperimentEnabled()))
  )
    return onUnavailable();
  try {
    return await invoke(client);
  } catch (error) {
    if (noteDaemonOutage(client, error)) return onUnavailable();
    throw toOperationError(error);
  }
}

const BOTS_GATE_MIRROR_RETRY_MS = 100;

function botsStorageUnavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.bots.storageFailed',
    message,
    details: { reason: 'storage_failed' },
    retry: { kind: 'never' },
  });
}

function botsGateMirrorFailed(): CanopyOperationError {
  return botsStorageUnavailable(
    'Bots could not save the setting the background service reads. Try again.',
  );
}

async function requireBotsGateMirroredForWrite(): Promise<void> {
  if (await syncBotsGateForDaemon(isBotsExperimentEnabled())) return;
  await new Promise<void>((resolve) => {
    setTimeout(resolve, BOTS_GATE_MIRROR_RETRY_MS);
  });
  if (await syncBotsGateForDaemon(isBotsExperimentEnabled())) return;
  throw botsGateMirrorFailed();
}

async function runDaemonWrite<Client extends DaemonBotsClientShape, Result>(
  acquireClient: () => Promise<Client>,
  operation: string,
  keyed: boolean,
  invoke: (client: Client) => Promise<Result>,
  onSuccessEvent:
    | BotEventsItem
    | ((result: Result) => BotEventsItem | null)
    | null,
  onUnavailable: () => Promise<Result> = botsDaemonUnavailable,
): Promise<Result> {
  const client = await openDaemonBotsClient(acquireClient, operation);
  if (client === null) return onUnavailable();
  await requireBotsGateMirroredForWrite();
  if (lostConnection(client)) return onUnavailable();
  let result: Result;
  try {
    result = await invoke(client);
  } catch (error) {
    throw toPostSendWriteError(error, client.signal.aborted, keyed);
  }
  if (sharedEventsStream === null && onSuccessEvent !== null) {
    const event =
      typeof onSuccessEvent === 'function'
        ? onSuccessEvent(result)
        : onSuccessEvent;
    if (event !== null) emitLocalBotEvent(event);
  }
  return result;
}

function instructionCallOptions(
  signal: AbortSignal,
  idempotencyKey?: string,
): {
  readonly signal: AbortSignal;
  readonly metadata?: { readonly idempotencyKey: string };
} {
  return idempotencyKey === undefined
    ? { signal }
    : { signal, metadata: { idempotencyKey } };
}

export function listBotsInDaemon(): Promise<BotListResult> {
  return runDaemonRead(getPeerClient, 'core.bots.list', (client) =>
    client.query('core.bots.list', {}),
  );
}

export function getBotInDaemon(params: BotGetParams): Promise<BotResult> {
  return runDaemonRead(getPeerClient, 'core.bots.get', (client) =>
    client.query('core.bots.get', params),
  );
}

export function updateBotPlacementInDaemon(
  params: BotPlacementUpdateParams,
  idempotencyKey?: string,
): Promise<BotResult> {
  return runDaemonWrite(
    getPeerClient,
    'core.bots.placement.update',
    idempotencyKey !== undefined,
    (client) =>
      client.instruction(
        'core.bots.placement.update',
        params,
        instructionCallOptions(client.signal, idempotencyKey),
      ),
    { kind: 'registry_changed' },
  );
}

export function setBotPlacementPinsInDaemon(
  params: BotPlacementPinsSetParams,
  idempotencyKey?: string,
): Promise<BotResult> {
  return runDaemonWrite(
    getPeerClient,
    'core.bots.placement.pins.set',
    idempotencyKey !== undefined,
    (client) =>
      client.instruction(
        'core.bots.placement.pins.set',
        params,
        instructionCallOptions(client.signal, idempotencyKey),
      ),
    { kind: 'registry_changed' },
  );
}

function storesOwnerScope(client: DaemonBotsClientShape): boolean {
  return (
    client.manifest.schemaRevisions?.get('core.bots.create') ===
    CORE_BOTS_OWNER_SCOPE_SCHEMA_REVISION
  );
}

function withoutOwnerScope(params: BotCreateParams): BotCreateParams {
  const { ownerScope, ...rest } = params;
  void ownerScope;
  return rest;
}

export function createBotInDaemon(
  params: BotCreateParams,
  idempotencyKey?: string,
): Promise<BotResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.create',
    idempotencyKey !== undefined,
    (client) =>
      client.instruction(
        'core.bots.create',
        storesOwnerScope(client) ? params : withoutOwnerScope(params),
        instructionCallOptions(client.signal, idempotencyKey),
      ),
    { kind: 'registry_changed' },
  );
}

export function updateBotInDaemon(
  params: BotUpdateParams,
  idempotencyKey?: string,
): Promise<BotResult> {
  return runDaemonWrite(
    getOwnerClient,
    'core.bots.update',
    idempotencyKey !== undefined,
    (client) =>
      client.instruction(
        'core.bots.update',
        params,
        instructionCallOptions(client.signal, idempotencyKey),
      ),
    { kind: 'registry_changed' },
  );
}

export function setBotPinsInDaemon(
  params: BotSetPinsParams,
  idempotencyKey?: string,
): Promise<BotResult> {
  return runDaemonWrite(
    getOwnerClient,
    'core.bots.pins.set',
    idempotencyKey !== undefined,
    (client) =>
      client.instruction(
        'core.bots.pins.set',
        params,
        instructionCallOptions(client.signal, idempotencyKey),
      ),
    { kind: 'registry_changed' },
  );
}

export function getBotModeInDaemon(botId: BotId): Promise<RemoteBotMode> {
  return runDaemonRead(getOwnerClient, 'core.bots.mode.get', (client) =>
    client.query('core.bots.mode.get', { botId }),
  );
}

export function getBotSettingsInDaemon(
  params: BotSettingsGetParams,
): Promise<BotSettingsGetResult> {
  return runDaemonRead(getOwnerClient, 'core.bots.settings.get', (client) =>
    client.query('core.bots.settings.get', params),
  );
}

export function getBotCheckInsInDaemon(
  params: BotCheckInsGetParams,
): Promise<BotCheckInsGetResult> {
  return runDaemonRead(getOwnerClient, 'core.bots.checkIns.get', (client) =>
    client.query('core.bots.checkIns.get', params),
  );
}

export function getBotTriggersInDaemon(
  params: BotTriggersGetParams,
): Promise<BotTriggersGetResult> {
  return runDaemonRead(getOwnerClient, 'core.bots.triggers.get', (client) =>
    client.query('core.bots.triggers.get', params),
  );
}

export function getBotBrowserProfileInDaemon(
  params: BotBrowserProfileGetParams,
): Promise<BotBrowserProfileGetResult> {
  return runDaemonRead(
    getOwnerClient,
    'core.bots.browserProfile.get',
    (client) => client.query('core.bots.browserProfile.get', params),
  );
}

export function saveBotSettingsInDaemon(
  params: BotSettingsSaveParams,
): Promise<BotSettingsSaveResult> {
  return runDaemonWrite(
    getOwnerClient,
    'core.bots.settings.save',
    false,
    (client) =>
      client.instruction('core.bots.settings.save', params, {
        signal: client.signal,
      }),
    params.kind === 'botModeIntroSeen' ||
      params.kind === 'resumeAfterUsageLimits' ||
      params.kind === 'triggers' ||
      params.kind === 'answersTelegram' ||
      params.kind === 'checkIns' ||
      params.kind === 'activeHours' ||
      params.kind === 'suggestionsPerDay' ||
      params.kind === 'browserProfile' ||
      params.kind === 'templateProvenance'
      ? null
      : { kind: 'settings_changed', botId: params.botId },
  );
}

function botPrimaryUnavailable(): CanopyOperationError {
  return botsStorageUnavailable(
    "The Bot's Primary chat could not be named. Try again.",
  );
}

const announcedPrimaryRevisions = new Map<BotId, number>();
const ANNOUNCED_PRIMARIES_KEPT = 256;

function announceBotPrimary({ botId, primaryRevision }: BotRecord): void {
  if (sharedEventsStream !== null || botEventListeners.size === 0) return;
  if (announcedPrimaryRevisions.get(botId) === primaryRevision) return;
  announcedPrimaryRevisions.set(botId, primaryRevision);
  if (announcedPrimaryRevisions.size > ANNOUNCED_PRIMARIES_KEPT) {
    const held = new Set<string>(
      getBotRegistryStore()
        .snapshot()
        .map((bot) => bot.botId),
    );
    for (const known of [...announcedPrimaryRevisions.keys()])
      if (known !== botId && !held.has(known))
        announcedPrimaryRevisions.delete(known);
  }
  emitLocalBotEvent({ kind: 'registry_changed' });
}

export async function setBotPrimaryInDaemon(
  params: BotPrimarySetParams,
  assertCurrent: () => true,
): Promise<BotRecord> {
  if (!selectDaemonBotsRoute()) throw botPrimaryUnavailable();
  ensureLabsGateSyncSubscribed();
  let client: ElectronDaemonOwnerClient;
  try {
    client = await getOwnerClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) throw botPrimaryUnavailable();
    throw toOperationError(error);
  }
  if (!client.manifest.has('operations', 'core.bots.primary.set'))
    throw botPrimaryUnavailable();
  await requireBotsGateMirroredForWrite();
  if (client.signal.aborted) throw botPrimaryUnavailable();
  assertCurrent();
  let result: BotResult;
  try {
    result = await client.instruction('core.bots.primary.set', params, {
      signal: client.signal,
    });
  } catch (error) {
    if (
      client.signal.aborted &&
      !(error instanceof CanopyClientError && isDefiniteRefusal(error.payload))
    )
      throw botPrimaryUnavailable();
    throw toPostSendWriteError(error, client.signal.aborted, false);
  }
  announceBotPrimary(result.bot);
  return result.bot;
}

export function readBotArchiveProgressInDaemon(
  params: BotArchiveProgressParams,
): Promise<BotArchiveProgressResult> {
  return runDaemonRead(getPeerClient, 'core.bots.archive.progress', (client) =>
    client.query('core.bots.archive.progress', params),
  );
}

export function archiveBotInDaemon(
  params: BotArchiveParams,
): Promise<BotArchiveResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.archive',
    false,
    (client) =>
      client.instruction('core.bots.archive', params, {
        signal: client.signal,
      }),
    { kind: 'registry_changed' },
  );
}

function botShareNotStopped(): Promise<never> {
  return Promise.reject(
    new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.bots.sharingNotStopped',
      message: BOT_ARCHIVE_SHARE_REFUSALS.sharing_not_stopped,
      details: { reason: 'sharing_not_stopped' },
      retry: { kind: 'never' },
    }),
  );
}

export function archiveBotStoppingShareInDaemon(
  botId: BotArchiveParams['botId'],
): Promise<BotArchiveResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.archive',
    false,
    async (client) => {
      if (!client.manifest.has('operations', 'core.bots.share.stop'))
        return botShareNotStopped();
      return client.instruction(
        'core.bots.archive',
        { botId, stopSharing: true },
        { signal: client.signal },
      );
    },
    { kind: 'registry_changed' },
    botShareNotStopped,
  );
}

export function unarchiveBotInDaemon(
  params: BotUnarchiveParams,
): Promise<BotResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.unarchive',
    false,
    (client) =>
      client.instruction('core.bots.unarchive', params, {
        signal: client.signal,
      }),
    { kind: 'registry_changed' },
  );
}

export function deleteBotInDaemon(
  params: BotDeleteParams,
  idempotencyKey?: string,
): Promise<BotResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.delete',
    idempotencyKey !== undefined,
    (client) =>
      client.instruction(
        'core.bots.delete',
        params,
        instructionCallOptions(client.signal, idempotencyKey),
      ),
    { kind: 'registry_changed' },
  );
}

export function dismissSharedBotUpdateInDaemon(
  params: BotSharedUpdateDismissParams,
): Promise<BotSharedUpdateDismissResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.sharedUpdates.dismiss',
    false,
    (client) =>
      client.instruction('core.bots.sharedUpdates.dismiss', params, {
        signal: client.signal,
      }),
    { kind: 'updates_changed', botId: params.botId },
  );
}

export async function runBotShareCallInDaemon<Result>(
  operation: string,
  invoke: (client: ElectronDaemonOwnerClient) => Promise<Result>,
): Promise<Result> {
  ensureLabsGateSyncSubscribed();
  let client: ElectronDaemonOwnerClient;
  try {
    client = await getReadyOwnerClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
      throw botShareUnavailableError();
    }
    throw toOperationError(error);
  }
  if (!client.manifest.has('operations', operation))
    throw botShareUnavailableError();
  await requireBotsGateMirroredForWrite();
  try {
    return await invoke(client);
  } catch (error) {
    throw toPostSendWriteError(error, client.signal.aborted, false);
  }
}

function botShareUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Bot sharing isn’t available right now. Try again.',
    retry: { kind: 'never' },
  });
}

export function checkSharedBotUpdatesInDaemon(
  params: BotSharedUpdatesCheckParams,
): Promise<BotSharedUpdatesCheckResult> {
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.sharedUpdates.check',
    (client) => client.query('core.bots.sharedUpdates.check', params),
  );
}

export function reviewSharedBotUpdateInDaemon(
  params: BotSharedUpdateReviewParams,
): Promise<BotSharedUpdateReviewResult> {
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.sharedUpdates.review',
    (client) => client.query('core.bots.sharedUpdates.review', params),
  );
}

export function applySharedBotUpdateInDaemon(
  params: BotSharedUpdateApplyParams,
): Promise<BotSharedUpdateApplyResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.sharedUpdates.apply',
    false,
    (client) =>
      client.instruction('core.bots.sharedUpdates.apply', params, {
        signal: client.signal,
      }),
    (result) =>
      result.status === 'applied'
        ? { kind: 'updates_changed', botId: params.botId }
        : null,
  );
}

export function listBotHeldTasksInDaemon(): Promise<BotHeldTasksListResult> {
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.heldTasks.list',
    (client) => client.query('core.bots.heldTasks.list', {}),
  );
}

function extractMonitorFailure(
  error: unknown,
): BotMonitorError | BotRegistryError | null {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : null;
  const details: unknown = payload?.details;
  const reason =
    typeof details === 'object' && details !== null && 'reason' in details
      ? details.reason
      : undefined;
  if (reason === 'unknown_bot') {
    return new BotRegistryError('unknown_bot');
  }
  if (
    reason === 'experiment_off' ||
    reason === 'limit_reached' ||
    reason === 'no_primary' ||
    reason === 'storage_failed'
  ) {
    return new BotMonitorError(reason);
  }
  return null;
}

const PROPOSAL_FAILURE_REASONS: ReadonlySet<string> =
  new Set<BotProposalFailure>([
    'experiment_off',
    'not_found',
    'accepted',
    'declined',
    'expired',
    'accept_in_progress',
    'quota_exceeded',
    'idempotency_conflict',
    'chat_state_unavailable',
    'unknown_bot',
    'name_conflict',
    'invalid_input',
    'unknown_project',
    'default_bot_protected',
    'revision_conflict',
    'instructions_changed',
    'instructions_too_long',
    'unknown_routine',
    'not_own_routine',
    'routine_changed',
    'wake_check_secret',
    'wake_check_invisible',
    'wake_check_blank',
    'wake_check_too_long',
    'wake_check_unchanged',
    'unknown_browser_profile',
    'browser_profile_agent_access_off',
    'browser_profile_not_created',
    'browser_profiles_unavailable',
    'turn_stopped',
    'storage_failed',
  ]);

function isBotProposalFailure(value: unknown): value is BotProposalFailure {
  return typeof value === 'string' && PROPOSAL_FAILURE_REASONS.has(value);
}

function extractProposalFailure(error: unknown): BotProposalError | null {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : null;
  if (!payload) return null;
  const details: unknown = payload.details;
  const reason =
    typeof details === 'object' && details !== null && 'reason' in details
      ? details.reason
      : undefined;
  if (!isBotProposalFailure(reason)) return null;
  const currentRevision =
    typeof details === 'object' &&
    details !== null &&
    'currentRevision' in details &&
    typeof details.currentRevision === 'number'
      ? details.currentRevision
      : undefined;
  return new BotProposalError(reason, {
    outcomeUnknown: payload.retry.kind === 'same_idempotency_key',
    ...(currentRevision !== undefined ? { currentRevision } : {}),
  });
}

function servesOperation(
  client: Pick<DaemonBotsClientShape, 'manifest'>,
  operation: string,
): boolean {
  return (
    client.manifest.has('operations', operation) &&
    (!operation.startsWith('core.bots.proposals.') ||
      client.manifest.schemaRevisions?.get('core.bots.proposals.get') ===
        CORE_BOTS_PROPOSALS_SCHEMA_REVISION)
  );
}

async function runDaemonBotsRead<Client extends DaemonBotsClientShape, Result>(
  acquireClient: () => Promise<Client>,
  operation: string,
  invoke: (client: Client) => Promise<Result>,
  onUnavailable: () => Result | Promise<Result>,
  onError: (error: unknown) => Result | Promise<Result>,
): Promise<Result> {
  if (!selectDaemonBotsRoute()) return onUnavailable();
  ensureLabsGateSyncSubscribed();
  let client: Client;
  try {
    client = await acquireClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
      return onUnavailable();
    }
    return onError(error);
  }
  if (!servesOperation(client, operation)) return onUnavailable();
  if (!(await syncBotsGateForDaemon(isBotsExperimentEnabled()))) {
    return onUnavailable();
  }
  try {
    return await invoke(client);
  } catch (error) {
    if (lostConnection(client)) return onError(error);
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
      return onUnavailable();
    }
    return onError(error);
  }
}

async function runDaemonBotsWrite<Client extends DaemonBotsClientShape, Result>(
  acquireClient: () => Promise<Client>,
  operation: string,
  invoke: (client: Client) => Promise<Result>,
  onUnavailable: (
    reason: DaemonBotsUnavailableReason,
  ) => Result | Promise<Result>,
  onPreSendError: (error: unknown) => Result | Promise<Result>,
  onPostSendError: (
    error: unknown,
    clientAborted: boolean,
  ) => Result | Promise<Result>,
  onSuccessEvent?: BotEventsItem,
): Promise<Result> {
  const unselected = daemonBotsRouteUnselectedReason();
  if (unselected !== null) return onUnavailable(unselected);
  ensureLabsGateSyncSubscribed();
  let client: Client;
  try {
    client = await acquireClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
      return onUnavailable(
        isDaemonOwnerClaimUnsupported(error)
          ? 'owner_claim_unsupported'
          : 'daemon_unreachable',
      );
    }
    return onPreSendError(error);
  }
  if (!servesOperation(client, operation)) {
    return onUnavailable('operation_not_served');
  }
  if (!(await syncBotsGateForDaemon(isBotsExperimentEnabled()))) {
    return onUnavailable('gate_mirror_failed');
  }
  let result: Result;
  try {
    result = await invoke(client);
  } catch (error) {
    return onPostSendError(error, client.signal.aborted);
  }
  if (onSuccessEvent !== undefined) {
    emitLocalBotEvent(onSuccessEvent);
  }
  return result;
}

const throwOperationError = (error: unknown): never => {
  throw toOperationError(error);
};

const throwPostSendWriteError = (
  error: unknown,
  clientAborted: boolean,
): never => {
  throw toPostSendWriteError(error, clientAborted, false);
};

export async function listBotMonitorsInDaemon(): Promise<BotMonitorsListResult> {
  if (!isBotsExperimentEnabled()) {
    throw new BotRegistryError('experiment_off');
  }
  const { monitors } = await runDaemonBotsRead(
    getPeerClient,
    'core.bots.monitors.list',
    (client) => client.query('core.bots.monitors.list', {}),
    () => {
      throw daemonB2UnavailableError(
        'Bot monitors are temporarily unavailable.',
      );
    },
    throwOperationError,
  );
  const { withCurrentMonitorTitles } =
    await import('../project-discovery/bots/monitor-titles');
  return { monitors: await withCurrentMonitorTitles(monitors) };
}

export async function listBotMonitorsForBotInDaemon(
  botId: BotId,
): Promise<readonly BotMonitorsListResult['monitors'][number][]> {
  try {
    const { monitors } = await listBotMonitorsInDaemon();
    return monitors.filter((record) => record.botId === botId);
  } catch (error) {
    const monitorError = extractMonitorFailure(error);
    if (monitorError instanceof BotMonitorError) throw monitorError;
    if (monitorError instanceof BotRegistryError) {
      throw new BotMonitorError('storage_failed');
    }
    if (error instanceof BotRegistryError) {
      throw new BotMonitorError(
        error.reason === 'experiment_off' ? 'experiment_off' : 'storage_failed',
      );
    }
    throw error;
  }
}

export async function stopBotMonitorInDaemon(
  params: BotMonitorStopParams,
): Promise<BotMonitorStopResult> {
  if (!isBotsExperimentEnabled()) {
    throw new BotRegistryError('experiment_off');
  }
  return runDaemonBotsWrite(
    getPeerClient,
    'core.bots.monitors.stop',
    (client) =>
      client.instruction('core.bots.monitors.stop', params, {
        signal: client.signal,
      }),
    () => {
      throw daemonB2UnavailableError(
        'Bot monitors are temporarily unavailable.',
      );
    },
    throwOperationError,
    throwPostSendWriteError,
    { kind: 'monitors_changed' },
  );
}

export async function stopBotMonitorActionInDaemon(
  params: BotMonitorStopParams,
): Promise<BotMonitorStopResult> {
  try {
    return await stopBotMonitorInDaemon(params);
  } catch (error) {
    const monitorError = extractMonitorFailure(error);
    if (monitorError instanceof BotMonitorError) throw monitorError;
    if (error instanceof BotMonitorError) throw error;
    throw new BotMonitorError('storage_failed');
  }
}

export async function startBotMonitorInDaemon(
  params: BotMonitorStartParams,
): Promise<BotMonitorStartResult> {
  if (!isBotsExperimentEnabled()) {
    throw new BotMonitorError('experiment_off');
  }
  const boundedParams: BotMonitorStartParams = {
    ...params,
    title: boundBotMonitorTitle(params.title),
  };
  const throwMonitorError = (error: unknown): never => {
    throw extractMonitorFailure(error) ?? new BotMonitorError('storage_failed');
  };
  return runDaemonBotsWrite(
    getReadyOwnerClient,
    'core.bots.monitors.start',
    (client) =>
      client.instruction('core.bots.monitors.start', boundedParams, {
        signal: client.signal,
      }),
    () => {
      throw new BotMonitorError('storage_failed');
    },
    throwMonitorError,
    throwMonitorError,
    { kind: 'monitors_changed' },
  );
}

const EVENTS_RECONNECT_BASE_MS = 1_000;
const EVENTS_RECONNECT_MAX_MS = 30_000;

const botEventListeners = new Set<(event: BotEventsItem) => void>();
let sharedEventsGeneration = 0;
let sharedEventsConnecting = false;
let sharedEventsLoggedMissingStream = false;
let sharedEventsStream: CanopyClientStreamHandle<BotEventsItem, object> | null =
  null;
let sharedEventsRetryTimer: ReturnType<typeof setTimeout> | null = null;
let sharedEventsAttempt = 0;
let sharedEventsStopLocal: (() => void) | null = null;
let sharedEventsStopLocalMonitors: (() => void) | null = null;
let sharedEventsStopHealth: (() => void) | null = null;

let pendingRegistryChangeBroadcast = false;

function dispatchBotEvent(event: BotEventsItem): void {
  for (const listener of Array.from(botEventListeners)) {
    try {
      listener(event);
    } catch {}
  }
}

function emitLocalBotEvent(event: BotEventsItem): void {
  if (event.kind !== 'registry_changed') {
    dispatchBotEvent(event);
    return;
  }
  if (pendingRegistryChangeBroadcast) return;
  pendingRegistryChangeBroadcast = true;
  queueMicrotask(() => {
    pendingRegistryChangeBroadcast = false;
    if (botEventListeners.size === 0) return;
    dispatchBotEvent(event);
  });
}

function scheduleReconnect(generation: number): void {
  if (
    generation !== sharedEventsGeneration ||
    botEventListeners.size === 0 ||
    sharedEventsRetryTimer !== null ||
    !isBotsExperimentEnabled() ||
    !selectDaemonBotsRoute()
  ) {
    return;
  }
  const baseMs = Math.min(
    EVENTS_RECONNECT_MAX_MS,
    EVENTS_RECONNECT_BASE_MS * 2 ** Math.min(sharedEventsAttempt, 5),
  );
  const delayMs = Math.round(baseMs * (0.8 + Math.random() * 0.4));
  sharedEventsAttempt += 1;
  sharedEventsRetryTimer = setTimeout(() => {
    sharedEventsRetryTimer = null;
    void connectSharedBotEvents(generation);
  }, delayMs);
  sharedEventsRetryTimer.unref?.();
}

async function connectSharedBotEvents(generation: number): Promise<void> {
  if (
    generation !== sharedEventsGeneration ||
    botEventListeners.size === 0 ||
    sharedEventsConnecting ||
    sharedEventsStream !== null ||
    !isBotsExperimentEnabled() ||
    !selectDaemonBotsRoute()
  ) {
    return;
  }
  sharedEventsConnecting = true;
  let shouldScheduleReconnect = false;
  try {
    let client: ElectronDaemonOwnerClient;
    try {
      client = await getOwnerClient();
    } catch {
      shouldScheduleReconnect = true;
      return;
    }
    if (
      generation !== sharedEventsGeneration ||
      botEventListeners.size === 0 ||
      !isBotsExperimentEnabled()
    ) {
      return;
    }
    if (botDeliveriesStartupUnlocked && botOwnerHandlerRegistered) {
      void openOwnerSettlement().catch(() => undefined);
    }
    if (!client.manifest.has('streams', 'core.bots.events')) {
      if (!sharedEventsLoggedMissingStream) {
        sharedEventsLoggedMissingStream = true;
        logMainProcessInfo(
          'Core daemon does not advertise core.bots.events; waiting for recovery',
        );
      }
      shouldScheduleReconnect = true;
      return;
    }
    ensureLabsGateSyncSubscribed();
    await syncBotsGateForDaemon(true);
    if (
      generation !== sharedEventsGeneration ||
      botEventListeners.size === 0 ||
      !isBotsExperimentEnabled()
    ) {
      return;
    }
    const attemptState: {
      handle: CanopyClientStreamHandle<BotEventsItem, object> | null;
      ended: boolean;
    } = { handle: null, ended: false };
    try {
      const opened = await client.openStream(
        'core.bots.events',
        {},
        {
          onFrame: (frame) => {
            if (
              generation !== sharedEventsGeneration ||
              botEventListeners.size === 0
            ) {
              return;
            }
            if (frame.kind === 'item') {
              if (
                frame.item.kind === 'settings_changed' &&
                frame.item.botId !== undefined
              ) {
                void markBotSessionsChangedInMain(frame.item.botId);
              }
              emitLocalBotEvent(frame.item);
            } else {
              attemptState.ended = true;
              if (
                attemptState.handle !== null &&
                sharedEventsStream === attemptState.handle
              ) {
                sharedEventsStream = null;
                scheduleReconnect(generation);
              }
            }
          },
        },
      );
      attemptState.handle = opened;
      if (
        generation !== sharedEventsGeneration ||
        botEventListeners.size === 0 ||
        !isBotsExperimentEnabled()
      ) {
        opened.close();
        return;
      }
      if (attemptState.ended) {
        opened.close();
        shouldScheduleReconnect = true;
        return;
      }
      sharedEventsStream = opened;
      sharedEventsAttempt = 0;
      sharedEventsLoggedMissingStream = false;
      emitLocalBotEvent({ kind: 'registry_changed' });
    } catch {
      shouldScheduleReconnect = true;
    }
  } finally {
    if (generation === sharedEventsGeneration) {
      sharedEventsConnecting = false;
    }
    if (shouldScheduleReconnect) {
      scheduleReconnect(generation);
    }
  }
}

function startSharedBotEventsIfNeeded(): void {
  if (sharedEventsStopLocal !== null) return;
  const generation = ++sharedEventsGeneration;
  ensureLabsGateSyncSubscribed();
  sharedEventsStopLocal = onBotRegistryCommitted(() => {
    emitLocalBotEvent({ kind: 'registry_changed' });
  });
  sharedEventsStopLocalMonitors = onBotMonitorsWritten(() => {
    emitLocalBotEvent({ kind: 'monitors_changed' });
  });
  sharedEventsStopHealth = getElectronDaemonHealth().onStatusChanged(
    (status) => {
      if (
        generation !== sharedEventsGeneration ||
        botEventListeners.size === 0 ||
        status.state !== 'ok' ||
        sharedEventsStream !== null ||
        !isBotsExperimentEnabled()
      ) {
        return;
      }
      if (sharedEventsRetryTimer !== null) {
        clearTimeout(sharedEventsRetryTimer);
        sharedEventsRetryTimer = null;
      }
      sharedEventsAttempt = 0;
      void connectSharedBotEvents(generation);
    },
  );
  if (isBotsExperimentEnabled()) {
    void syncBotsGateForDaemon(true);
    void connectSharedBotEvents(generation);
  } else {
    void syncBotsGateDisabledIfFileExists();
  }
}

function stopSharedBotEvents(): void {
  sharedEventsGeneration += 1;
  sharedEventsStopHealth?.();
  sharedEventsStopHealth = null;
  disconnectSharedDaemonStream();
  sharedEventsStopLocal?.();
  sharedEventsStopLocal = null;
  sharedEventsStopLocalMonitors?.();
  sharedEventsStopLocalMonitors = null;
  sharedEventsConnecting = false;
  pendingRegistryChangeBroadcast = false;
}

export async function startCreationMonitorInDaemon(
  creator: TaskCreator,
  task: { projectId: string; taskId: string; title: string | null },
): Promise<TaskMonitoringReceipt> {
  if (creator.botId === APP_ADVISOR_BOT_ID) {
    return {
      state: 'not_started',
      message: 'Monitoring needs a Bot with a Primary chat.',
    };
  }
  try {
    await startBotMonitorInDaemon({
      botId: creator.botId,
      projectId: task.projectId,
      taskId: task.taskId,
      title: task.title,
      startedBy: 'creation',
    });
    return { state: 'started' };
  } catch (error) {
    if (error instanceof BotMonitorError) {
      if (error.reason === 'limit_reached')
        return { state: 'not_started', message: BOT_MONITOR_LIMIT_MESSAGE };
      if (error.reason === 'experiment_off')
        return { state: 'not_started', message: 'Bots are unavailable.' };
      if (error.reason === 'no_primary')
        return {
          state: 'not_started',
          message: 'Monitoring needs a Bot with a Primary chat.',
        };
    }
    logBotsWarn('Could not start monitoring a created task', error);
    return {
      state: 'not_started',
      message: 'Monitoring could not be started. Try bots.monitor.start.',
    };
  }
}

export async function notifyBotMonitorsInDaemon(
  params: BotMonitorNotifyParams,
): Promise<void> {
  await runDaemonBotsWrite(
    getReadyOwnerClient,
    'core.bots.monitors.notify',
    async (client) => {
      await client.instruction('core.bots.monitors.notify', params, {
        signal: client.signal,
      });
    },
    () => {
      throw daemonB2UnavailableError(
        'Bot monitors are temporarily unavailable.',
      );
    },
    throwOperationError,
    throwPostSendWriteError,
  );
}

export function noteBotChatTerminalInDaemon(
  event: BotMonitorChatTerminalInput & {
    readonly sourceInputId: string;
    readonly resumesInputIds?: readonly string[];
  },
): void {
  const address =
    'botId' in event.address
      ? isBotId(event.address.botId)
        ? {
            botId: event.address.botId,
            taskId: event.address.taskId,
            chatId: event.address.chatId,
          }
        : null
      : {
          projectId: event.address.projectId,
          taskId: event.address.taskId,
          chatId: event.address.chatId,
        };
  if (address === null) return;
  void notifyBotMonitorsInDaemon({
    kind: 'chat_terminal',
    event: {
      eventId: event.eventId,
      address,
      sourceInputId: event.sourceInputId,
      occurredAt: event.occurredAt,
      disposition: event.disposition,
      ...(event.endReason !== undefined ? { endReason: event.endReason } : {}),
      ...(event.resumesInputIds !== undefined
        ? { resumesInputIds: [...event.resumesInputIds] }
        : {}),
    },
  }).catch(() => undefined);
}

export function noteBotMonitorScopeEndedInDaemon(
  scopeProjectId: string,
  worktreeId: string,
): void {
  void notifyBotMonitorsInDaemon({
    kind: 'scope_ended',
    scopeProjectId,
    worktreeId,
  }).catch((error: unknown) => {
    logBotsWarn('Could not end Bot monitors of a removed task', error);
  });
}

export function noteBotMonitorProjectEndedInDaemon(
  scopeProjectId: string,
): void {
  void notifyBotMonitorsInDaemon({
    kind: 'project_ended',
    scopeProjectId,
  }).catch((error: unknown) => {
    logBotsWarn('Could not end Bot monitors of a deleted project', error);
  });
}

export async function endBotMonitorsForBotInDaemon(
  botId: BotId,
): Promise<void> {
  await notifyBotMonitorsInDaemon({ kind: 'bot_ended', botId });
}

export async function createBotProposalInDaemon(
  params: BotProposalCreateParams,
  options?: {
    readonly assertCurrent?: () => true;
    readonly signal?: AbortSignal;
  },
): Promise<BotProposalProposeResult> {
  if (!isBotsExperimentEnabled()) {
    throw new BotProposalError('experiment_off');
  }
  return runDaemonBotsWrite(
    getReadyOwnerClient,
    'core.bots.proposals.create',
    async (client) => {
      if (params.requestKey === undefined) {
        options?.assertCurrent?.();
        if (options?.signal?.aborted === true) {
          throw new BotProposalError('turn_stopped');
        }
      }
      const needsAdmissionToken =
        options?.assertCurrent !== undefined || options?.signal !== undefined;
      const admissionToken = needsAdmissionToken ? randomUUID() : undefined;
      if (admissionToken !== undefined) {
        activeProposalAdmissions.set(admissionToken, {
          ...(options?.assertCurrent !== undefined
            ? { assertCurrent: options.assertCurrent }
            : {}),
          ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        });
      }
      try {
        return await client.instruction(
          'core.bots.proposals.create',
          admissionToken !== undefined ? { ...params, admissionToken } : params,
          { signal: client.signal },
        );
      } finally {
        if (admissionToken !== undefined) {
          activeProposalAdmissions.delete(admissionToken);
        }
      }
    },
    () => {
      throw new BotProposalError('storage_failed');
    },
    (error) => {
      throw (
        extractProposalFailure(error) ?? new BotProposalError('storage_failed')
      );
    },
    (error, clientAborted) => {
      const admissionError = extractAdmissionFailure(error);
      if (admissionError) throw admissionError;
      if (
        error instanceof DiscoveryError ||
        error instanceof BotProposalError
      ) {
        throw error;
      }
      const proposalError = extractProposalFailure(error);
      if (proposalError) throw proposalError;
      throw new BotProposalError('storage_failed', {
        outcomeUnknown: clientAborted,
      });
    },
  );
}

export async function getBotProposalViewInDaemon(
  chatId: string,
  proposalId: string,
): Promise<BotProposalView | null> {
  if (!isBotsExperimentEnabled()) return null;
  return runDaemonBotsRead(
    getReadyOwnerClient,
    'core.bots.proposals.get',
    async (client) => {
      const result = await client.query('core.bots.proposals.get', {
        kind: 'view',
        chatId,
        proposalId,
      });
      return result.kind === 'view' ? result.view : null;
    },
    () => null,
    () => null,
  );
}

export async function answerBotProposalInDaemon(
  params: Exclude<
    BotProposalAnswerParams,
    { answer: 'set_always_allow' | 'undo_routine' }
  >,
): Promise<BotProposalAnswerResult> {
  if (!isBotsExperimentEnabled()) {
    return { view: null, error: 'unavailable' };
  }
  return runDaemonBotsWrite<ElectronDaemonOwnerClient, BotProposalAnswerResult>(
    getReadyOwnerClient,
    'core.bots.proposals.answer',
    (client) =>
      client.instruction('core.bots.proposals.answer', params, {
        signal: client.signal,
      }),
    () => ({ view: null, error: 'try_again' }),
    () => ({ view: null, error: 'try_again' }),
    (error, clientAborted) => {
      const proposalError = extractProposalFailure(error);
      const unavailable =
        proposalError?.reason === 'experiment_off' ||
        proposalError?.reason === 'not_found' ||
        ((error instanceof CanopyClientError ||
          error instanceof CanopyOperationError) &&
          error.payload.kind === 'capability_unavailable');
      return {
        view: null,
        error: unavailable
          ? 'unavailable'
          : clientAborted || proposalError?.outcomeUnknown
            ? 'outcome_unknown'
            : 'try_again',
      };
    },
  );
}

export async function getBotRoutineUndoInDaemon(
  chatId: string,
  undoId: string,
): Promise<BotRoutineUndoView> {
  if (!isBotsExperimentEnabled()) return { state: null, error: null };
  return runDaemonBotsRead(
    getReadyOwnerClient,
    'core.bots.proposals.get',
    async (client) => {
      const result = await client.query('core.bots.proposals.get', {
        kind: 'routine_undo',
        chatId,
        undoId,
      });
      return result.kind === 'routine_undo'
        ? result.view
        : { state: null, error: null };
    },
    () => ({ state: null, error: null }),
    () => ({ state: null, error: null }),
  );
}

export async function undoBotRoutineChangeInDaemon(
  chatId: string,
  undoId: string,
): Promise<BotRoutineUndoView> {
  if (!isBotsExperimentEnabled()) {
    return { state: null, error: 'unavailable' };
  }
  return runDaemonBotsWrite(
    getReadyOwnerClient,
    'core.bots.proposals.answer',
    async (client) => {
      const result = await client.instruction(
        'core.bots.proposals.answer',
        { answer: 'undo_routine', chatId, undoId },
        { signal: client.signal },
      );
      if (result.routineUndo !== undefined) return result.routineUndo;
      return {
        state: null,
        error:
          result.error === 'unavailable' ||
          result.error === 'undo_changed' ||
          result.error === 'undo_gone'
            ? result.error
            : 'try_again',
      };
    },
    () => ({ state: 'available', error: 'try_again' }),
    () => ({ state: 'available', error: 'try_again' }),
    (error) => {
      const proposalError = extractProposalFailure(error);
      const unavailable =
        proposalError?.reason === 'experiment_off' ||
        ((error instanceof CanopyClientError ||
          error instanceof CanopyOperationError) &&
          error.payload.kind === 'capability_unavailable');
      return {
        state: unavailable ? null : 'available',
        error: unavailable ? 'unavailable' : 'try_again',
      };
    },
  );
}

export type BotApprovalRouteFailure = {
  readonly kind: 'unavailable' | 'outcome_unknown';
};
const APPROVALS_UNAVAILABLE: BotApprovalRouteFailure = { kind: 'unavailable' };

function isOutcomeUnknown(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'outcomeUnknown' in value &&
    value.outcomeUnknown === true
  );
}

function runBotApprovalWrite<Result>(
  operation: string,
  invoke: (client: ElectronDaemonOwnerClient) => Promise<Result>,
): Promise<Result | BotApprovalRouteFailure> {
  if (!isBotsExperimentEnabled()) {
    return Promise.resolve(APPROVALS_UNAVAILABLE);
  }
  return runDaemonBotsWrite<
    ElectronDaemonOwnerClient,
    Result | BotApprovalRouteFailure
  >(
    getReadyOwnerClient,
    operation,
    invoke,
    () => APPROVALS_UNAVAILABLE,
    () => APPROVALS_UNAVAILABLE,
    (error, clientAborted) => {
      const details =
        error instanceof CanopyClientError ||
        error instanceof CanopyOperationError
          ? error.payload.details
          : undefined;
      return clientAborted || isOutcomeUnknown(details)
        ? { kind: 'outcome_unknown' }
        : APPROVALS_UNAVAILABLE;
    },
  );
}

export interface BotApprovalsChangedChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const botApprovalChangeListeners = new Set<
  (chat: BotApprovalsChangedChat) => void
>();
const pendingBotApprovalChanges = new Map<string, BotApprovalsChangedChat>();

export function onBotApprovalsChanged(
  listener: (chat: BotApprovalsChangedChat) => void,
): () => void {
  botApprovalChangeListeners.add(listener);
  return (): void => {
    botApprovalChangeListeners.delete(listener);
  };
}

function emitBotApprovalsChanged(chat: BotApprovalsChangedChat): void {
  if (botApprovalChangeListeners.size === 0) return;
  const key = JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);
  if (pendingBotApprovalChanges.has(key)) return;
  pendingBotApprovalChanges.set(key, {
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  });
  if (pendingBotApprovalChanges.size > 1) return;
  queueMicrotask(() => {
    const chats = Array.from(pendingBotApprovalChanges.values());
    pendingBotApprovalChanges.clear();
    for (const changed of chats) {
      for (const listener of Array.from(botApprovalChangeListeners)) {
        try {
          listener(changed);
        } catch {}
      }
    }
  });
}

async function notifyingBotApprovalWrite<Result>(
  chat: BotApprovalsChangedChat,
  write: Promise<Result>,
): Promise<Result> {
  try {
    return await write;
  } finally {
    emitBotApprovalsChanged(chat);
  }
}

function describeCheckToolError(error: unknown): string {
  if (error instanceof CanopyClientError) {
    return `${error.payload.kind}/${error.payload.code}`;
  }
  if (error instanceof CanopyOperationError) {
    return `${error.payload.kind}/${error.payload.code}`;
  }
  return error instanceof Error ? error.name : typeof error;
}

export async function checkBotToolInDaemon(
  params: BotToolCheckParams,
): Promise<string | null> {
  const unavailable = (reason: string, error?: unknown): BotToolCheckResult => {
    logMainProcessWarn(
      `[bots] Bot tool check failed closed: ${reason}`,
      error === undefined ? undefined : describeCheckToolError(error),
    );
    return { refusal: BOT_MODE_CHECK_FAILED_MESSAGE };
  };
  if (!isBotsExperimentEnabled()) return unavailable('experiment_off').refusal;
  const result = await runDaemonBotsWrite<
    ElectronDaemonOwnerClient,
    BotToolCheckResult
  >(
    getReadyOwnerClient,
    'core.bots.approvals.checkTool',
    (client) =>
      client.instruction('core.bots.approvals.checkTool', params, {
        signal: client.signal,
      }),
    (reason) => unavailable(reason),
    (error) => unavailable('owner_client_failed', error),
    (error, clientAborted) =>
      unavailable(clientAborted ? 'send_aborted' : 'send_failed', error),
  );
  return result.refusal;
}

export function resolveBotApprovalInDaemon(
  request: BotApprovalResolveParams['request'],
  toolUseId: string | null,
): Promise<BotApprovalResolveResult | BotApprovalRouteFailure> {
  if (botApprovalCallBytes(request.call) > BOT_APPROVAL_LIMITS.callBytes)
    return Promise.resolve({ kind: 'cannot_queue', reason: 'too_large' });
  const params: BotApprovalResolveParams = {
    request,
    toolUseId: toolUseId === '' ? null : toolUseId,
  };
  return notifyingBotApprovalWrite(
    request.chat,
    runBotApprovalWrite('core.bots.approvals.resolve', (client) =>
      client.instruction('core.bots.approvals.resolve', params, {
        signal: client.signal,
      }),
    ),
  );
}

export function claimBotApprovalInDaemon(
  params: BotApprovalClaimParams,
): Promise<BotApprovalClaimResult | BotApprovalRouteFailure> {
  return notifyingBotApprovalWrite(
    params.chat,
    runBotApprovalWrite('core.bots.approvals.claim', (client) =>
      client.instruction('core.bots.approvals.claim', params, {
        signal: client.signal,
      }),
    ),
  );
}

export async function answerBotApprovalInDaemon(
  params: BotApprovalAnswerParams,
  chat: BotApprovalsChangedChat,
): Promise<BotApprovalAnswerResult | BotApprovalRouteFailure> {
  const result = await notifyingBotApprovalWrite(
    chat,
    runBotApprovalWrite('core.bots.approvals.answer', (client) =>
      client.instruction('core.bots.approvals.answer', params, {
        signal: client.signal,
      }),
    ),
  );
  if (params.alwaysAllow === true) emitBotSavedRulesChanged();
  return result;
}

export async function listBotApprovalsInDaemon(
  params: BotApprovalListParams,
): Promise<readonly BotApprovalRow[] | null> {
  if (!isBotsExperimentEnabled()) return null;
  return runDaemonBotsRead(
    getReadyOwnerClient,
    'core.bots.approvals.list',
    async (client) =>
      (await client.query('core.bots.approvals.list', params)).approvals,
    () => null,
    () => null,
  );
}

export async function listBotModeExceptionsInDaemon(): Promise<
  readonly BotModeException[] | null
> {
  if (!isBotsExperimentEnabled()) return null;
  return runDaemonBotsRead(
    getReadyOwnerClient,
    'core.bots.approvals.list',
    async (client) =>
      (
        await client.query('core.bots.approvals.list', {
          only: 'exceptions',
        })
      ).exceptions ?? null,
    () => null,
    () => null,
  );
}

export interface BotSavedRules {
  readonly exceptions: readonly BotModeException[];
  readonly uploadRules: readonly BotUploadRule[];
}

export async function listBotSavedRulesInDaemon(): Promise<BotSavedRules | null> {
  if (!isBotsExperimentEnabled()) return null;
  return runDaemonBotsRead(
    getReadyOwnerClient,
    'core.bots.approvals.list',
    async (client) => {
      const result = await client.query('core.bots.approvals.list', {
        only: 'exceptions',
      });
      return result.exceptions === undefined
        ? null
        : {
            exceptions: result.exceptions,
            uploadRules: result.uploadRules ?? [],
          };
    },
    () => null,
    () => null,
  );
}

const botSavedRuleChangeListeners = new Set<() => void>();

export function onBotSavedRulesChanged(listener: () => void): () => void {
  botSavedRuleChangeListeners.add(listener);
  return (): void => {
    botSavedRuleChangeListeners.delete(listener);
  };
}

export function emitBotSavedRulesChanged(): void {
  for (const listener of Array.from(botSavedRuleChangeListeners)) {
    try {
      listener();
    } catch {}
  }
}

export async function removeBotRuleInDaemon(
  params: BotApprovalRemoveRuleParams,
): Promise<BotApprovalRemoveRuleResult | BotApprovalRouteFailure> {
  try {
    return await runBotApprovalWrite(
      'core.bots.approvals.removeRule',
      (client) =>
        client.instruction('core.bots.approvals.removeRule', params, {
          signal: client.signal,
        }),
    );
  } finally {
    emitBotSavedRulesChanged();
  }
}

const alwaysAllowUnavailable = (): never => {
  throw daemonB2UnavailableError(
    'Always allow isn’t available right now. Try again.',
  );
};

export async function readBotAlwaysAllow(): Promise<boolean> {
  if (!isBotsExperimentEnabled()) {
    throw new BotProposalError('experiment_off');
  }
  return runDaemonBotsRead(
    getReadyOwnerClient,
    'core.bots.proposals.get',
    async (client) => {
      const result = await client.query('core.bots.proposals.get', {
        kind: 'always_allow',
      });
      return result.kind === 'always_allow'
        ? result.enabled
        : alwaysAllowUnavailable();
    },
    alwaysAllowUnavailable,
    throwOperationError,
  );
}

export async function setBotAlwaysAllow(enabled: boolean): Promise<void> {
  if (!isBotsExperimentEnabled()) {
    throw new BotProposalError('experiment_off');
  }
  await runDaemonBotsWrite(
    getReadyOwnerClient,
    'core.bots.proposals.answer',
    (client) =>
      client.instruction(
        'core.bots.proposals.answer',
        { answer: 'set_always_allow', enabled },
        { signal: client.signal },
      ),
    alwaysAllowUnavailable,
    throwOperationError,
    throwPostSendWriteError,
  );
}

function botWorkUnavailable(): Promise<never> {
  return Promise.reject(
    botsStorageUnavailable(
      "This Bot's work isn't available right now. Try again.",
    ),
  );
}

export function listBotWorkInDaemon(
  params: BotWorkListParams,
): Promise<BotWorkListResult> {
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.work.list',
    (client) => client.query('core.bots.work.list', params),
    botWorkUnavailable,
  );
}

const pendingWorkReads = new Set<() => void>();

function isUncertainWorkWrite(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.retry.kind === 'same_idempotency_key' ||
      isOutcomeUnknown(error.payload.details))
  );
}

async function reconcileBotWork(
  botId: BotId,
  afterRequestKey: string,
  reconcile: (items: BotWorkListResult['items']) => Promise<void> | void,
): Promise<void> {
  const signal = routeLifetime.signal;
  let delay = 1000;
  const read = async (): Promise<void> => {
    if (signal.aborted) return;
    try {
      const current = await listBotWorkInDaemon({ botId, afterRequestKey });
      if (!signal.aborted) await reconcile(current.items);
    } catch (error) {
      if (
        signal.aborted ||
        (error instanceof CanopyOperationError &&
          (error.payload.kind === 'not_found' ||
            error.payload.kind === 'permission_denied'))
      )
        return;
      const resume = (): void => {
        if (!pendingWorkReads.delete(resume)) return;
        clearTimeout(timer);
        void read();
      };
      const timer = setTimeout(resume, delay);
      timer.unref();
      pendingWorkReads.add(resume);
      delay = Math.min(delay * 2, 30000);
    }
  };
  await read();
}

export async function applyBotWorkInDaemon(
  params: BotWorkApplyParams,
): Promise<BotWorkApplyResult> {
  let result: BotWorkApplyResult;
  try {
    result = await runDaemonWrite(
      getReadyOwnerClient,
      'core.bots.work.apply',
      true,
      (client) =>
        client.instruction(
          'core.bots.work.apply',
          params,
          instructionCallOptions(client.signal, params.requestKey),
        ),
      null,
      botWorkUnavailable,
    );
  } catch (error) {
    const { botId, change } = params;
    const itemId = change.itemId;
    if (itemId && isUncertainWorkWrite(error)) {
      await reconcileBotWork(botId, params.requestKey, (items) => {
        const item = items.find((entry) => entry.itemId === itemId);
        if (!item) {
          notifyBotWorkWritten({
            botId,
            item: { itemId, revision: 0 },
            deleted: true,
          });
        } else if (
          change.kind === 'track' ||
          item.revision > change.expectedRevision
        ) {
          notifyBotWorkWritten({ botId, item, deleted: false });
        }
      });
    }
    throw error;
  }
  notifyBotWorkWritten({
    botId: params.botId,
    item: result.item,
    deleted: params.change.kind === 'delete',
  });
  return result;
}

function botSignInsUnavailable(): Promise<never> {
  return Promise.reject(
    botsStorageUnavailable(
      "This Bot's login items aren't available right now. Try again.",
    ),
  );
}

export function listBotSignInsInDaemon(
  params: BotSignInListParams,
): Promise<BotSignInListResult> {
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.signIns.list',
    (client) => client.query('core.bots.signIns.list', params),
    botSignInsUnavailable,
  );
}

export async function recordBotSignInInDaemon(
  params: BotSignInRecordParams,
): Promise<BotSignInRecordResult> {
  const result = await runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.signIns.record',
    false,
    (client) =>
      client.instruction(
        'core.bots.signIns.record',
        params,
        instructionCallOptions(client.signal),
      ),
    null,
    botSignInsUnavailable,
  );
  notifyBotSignInsChanged();
  return result;
}

export async function resolveBotSignInInDaemon(
  params: BotSignInResolveParams,
): Promise<BotSignInResolveResult> {
  const result = await runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.signIns.resolve',
    false,
    (client) =>
      client.instruction(
        'core.bots.signIns.resolve',
        params,
        instructionCallOptions(client.signal),
      ),
    null,
    botSignInsUnavailable,
  );
  notifyBotSignInsChanged();
  return result;
}

export function claimBotSuggestionInDaemon(
  params: BotSuggestionClaimParams,
): Promise<BotSuggestionClaimResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.suggestions.claim',
    true,
    (client) =>
      client.instruction(
        'core.bots.suggestions.claim',
        params,
        instructionCallOptions(client.signal, params.requestKey),
      ),
    null,
    botWorkUnavailable,
  );
}

function botDecisionsUnavailable(): Promise<never> {
  return Promise.reject(
    botsStorageUnavailable(
      "This Bot's decisions aren't available right now. Try again.",
    ),
  );
}

function botDecisionsOff(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.bots.unavailable',
    message: 'Bot decisions are off.',
    details: { reason: 'experiment_off' },
    retry: { kind: 'never' },
  });
}

export function listBotDecisionsInDaemon(
  params: BotDecisionsListParams,
): Promise<BotDecisionsListResult> {
  if (!isBotDecisionsEnabled()) return Promise.reject(botDecisionsOff());
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.decisions.list',
    (client) => client.query('core.bots.decisions.list', params),
    botDecisionsUnavailable,
  );
}

export function readBotDecisionArtifactInDaemon(
  params: BotDecisionsReadArtifactParams,
): Promise<BotDecisionsReadArtifactResult> {
  if (!isBotDecisionsEnabled()) return Promise.reject(botDecisionsOff());
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.decisions.readArtifact',
    (client) => client.query('core.bots.decisions.readArtifact', params),
    botDecisionsUnavailable,
  );
}

export function applyBotDecisionInDaemon(
  params: BotDecisionsApplyParams,
): Promise<BotDecisionsApplyResult> {
  if (!isBotDecisionsEnabled()) return Promise.reject(botDecisionsOff());
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.decisions.apply',
    true,
    (client) =>
      client.instruction(
        'core.bots.decisions.apply',
        params,
        instructionCallOptions(client.signal, params.requestKey),
      ),
    null,
    botDecisionsUnavailable,
  );
}

export function answerBotDecisionInDaemon(
  params: BotDecisionsAnswerParams,
  canSend: () => boolean = () => true,
): Promise<BotDecisionsAnswerResult> {
  if (!isBotDecisionsEnabled()) return Promise.reject(botDecisionsOff());
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.decisions.answer',
    true,
    (client) =>
      canSend()
        ? client.instruction(
            'core.bots.decisions.answer',
            params,
            instructionCallOptions(client.signal, params.requestKey),
          )
        : Promise.reject(botDecisionsOff()),
    null,
    botDecisionsUnavailable,
  );
}

export async function runLegacyTaskMigrationInDaemon(
  params: BotLegacyMigrationRunParams,
): Promise<BotLegacyMigrationRunResult> {
  if (!isBotsExperimentEnabled()) {
    return { status: 'failed', step: 'admission', reason: 'experiment_off' };
  }
  if (!selectDaemonBotsRoute()) {
    return { status: 'pending', step: 'admission' };
  }
  ensureLabsGateSyncSubscribed();
  let client: ElectronDaemonOwnerClient;
  try {
    client = await getReadyOwnerClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
    }
    return { status: 'pending', step: 'admission' };
  }
  if (!client.manifest.has('operations', 'core.bots.legacyMigration.run')) {
    return { status: 'pending', step: 'admission' };
  }
  const gateSynced = await syncBotsGateForDaemon(isBotsExperimentEnabled());
  if (!gateSynced) {
    return { status: 'pending', step: 'admission' };
  }
  try {
    const result = await client.instruction(
      'core.bots.legacyMigration.run',
      params,
      { signal: client.signal },
    );
    if (result.status === 'done' && sharedEventsStream === null) {
      emitLocalBotEvent({ kind: 'registry_changed' });
    }
    return result;
  } catch (error) {
    noteDaemonOutage(client, error);
    return { status: 'pending', step: 'admission' };
  }
}

export async function getLegacyTaskMigrationInDaemon(
  taskId: string,
): Promise<BotLegacyMigrationGetResult> {
  if (!isBotsExperimentEnabled()) {
    return { state: 'none' };
  }
  if (!selectDaemonBotsRoute()) {
    return { state: 'unreadable' };
  }
  ensureLabsGateSyncSubscribed();
  let client: ElectronDaemonOwnerClient;
  try {
    client = await getReadyOwnerClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
    }
    return { state: 'unreadable' };
  }
  if (!client.manifest.has('operations', 'core.bots.legacyMigration.get')) {
    return { state: 'unreadable' };
  }
  const gateSynced = await syncBotsGateForDaemon(isBotsExperimentEnabled());
  if (!gateSynced) {
    return { state: 'unreadable' };
  }
  try {
    return await client.query('core.bots.legacyMigration.get', { taskId });
  } catch (error) {
    noteDaemonOutage(client, error);
    return { state: 'unreadable' };
  }
}

export async function listLegacyTaskMigrationsInDaemon(): Promise<
  readonly BotLegacyMigrationListing[]
> {
  if (!isBotsExperimentEnabled()) {
    return [];
  }
  if (!selectDaemonBotsRoute()) {
    return [];
  }
  ensureLabsGateSyncSubscribed();
  let client: ElectronDaemonOwnerClient;
  try {
    client = await getReadyOwnerClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
    }
    return [];
  }
  if (!client.manifest.has('operations', 'core.bots.legacyMigration.list')) {
    return [];
  }
  const gateSynced = await syncBotsGateForDaemon(isBotsExperimentEnabled());
  if (!gateSynced) {
    return [];
  }
  try {
    const { migrations } = await client.query(
      'core.bots.legacyMigration.list',
      {},
    );
    return migrations;
  } catch (error) {
    noteDaemonOutage(client, error);
    return [];
  }
}

export function subscribeDaemonBotEvents(
  onEvent: (event: BotEventsItem) => void,
): () => void {
  botEventListeners.add(onEvent);
  startSharedBotEventsIfNeeded();
  let unsubscribed = false;
  return (): void => {
    if (unsubscribed) return;
    unsubscribed = true;
    botEventListeners.delete(onEvent);
    if (botEventListeners.size === 0) {
      stopSharedBotEvents();
    }
  };
}

export function resetDaemonBotsRouteForTesting(): void {
  void disposeDaemonBotsRoute();
  for (const entry of archiveStops.values()) clearTimeout(entry.timer);
  archiveStops.clear();
  routeLifetime = new AbortController();
  resetMainBotStoreContextForTesting();
  fallbackProposalStore = null;
  botDeliveriesStartupUnlocked = false;
  ownerClaimUnsupported = false;
  instructionChangesSingleton = null;
  queuedBotsGate = null;
  botsGateSyncQueue = Promise.resolve(true);
}
