import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TaskMonitoringReceipt } from '@canopy/agent-actions/families/projects/receipts';
import { BRAND } from '@canopy/brand/current';
import {
  CanopyClientError,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { withBotRegistryFileLock } from '@canopy/core-runtime/node/bots/registry-store';
import {
  boundBotMonitorTitle,
  BotMonitorError,
  createBotMonitorStore,
} from '@canopy/core-runtime/node/bots/monitor-store';
import {
  BOT_MONITOR_LIMIT_MESSAGE,
  botMonitorBatchMessage,
  createBotMonitorService,
  type BotMonitorChatTerminalInput,
  type BotMonitorDestination,
  type BotMonitorService,
} from '@canopy/core-runtime/node/bots/monitors';
import type {
  BotProposalBrief,
  BotProposalBriefPort,
  BotProposalNoticeDelivery,
} from '@canopy/core-runtime/node/bots/proposal-notices';
import {
  BotProposalError,
  createBotProposalStore,
  type BotAlwaysAllowWriter,
  type BotProposalFailure,
  type BotProposalStore,
} from '@canopy/core-runtime/node/bots/proposal-store';
import type {
  BotProposalProposeResult,
  BotProposalRuntime,
  BotProposalService,
} from '@canopy/core-runtime/node/bots/proposals';
import {
  createBotTaskResultDelivery,
  type AppendOutcome,
  type BotTaskResultDelivery,
  type ChatStorage,
  type TaskChatRef,
  type TaskResultChatMessage,
} from '@canopy/core-runtime/node/bots/task-result-delivery';
import type { BotActivityStop } from '@canopy/core-runtime/node/bots/archive';
import type { BotWakeCheckIo } from '@canopy/core-runtime/node/bots/wake-check';
import type {
  PersistedChatMessage,
  TaskCreator,
} from '@canopy/desktop-shared/types';
import { chatDisplayLabel } from '@canopy/protocol';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import {
  BOT_GRANTS,
  type BotArchiveParams,
  type BotArchiveProgressParams,
  type BotArchiveProgressResult,
  type BotArchiveResult,
  type BotCreateParams,
  type BotDeleteParams,
  BotCreateParamsSchema,
  BotSetPinsParamsSchema,
  BotUpdateParamsSchema,
  CORE_BOTS_PROPOSALS_SCHEMA_REVISION,
  BOT_APPROVAL_LIMITS,
  botApprovalCallBytes,
  type BotApprovalAnswerParams,
  type BotApprovalAnswerResult,
  type BotApprovalClaimParams,
  type BotApprovalClaimResult,
  type BotApprovalListParams,
  type BotModeException,
  type BotApprovalResolveParams,
  type BotApprovalResolveResult,
  type BotApprovalRow,
  type BotEventsItem,
  type BotGetParams,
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
  type BotSetPinsParams,
  type BotSettingsGetParams,
  type BotSettingsGetResult,
  type BotSettingsSaveParams,
  type BotSettingsSaveResult,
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
  BOT_ARCHIVE_SHARE_REFUSALS,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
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
import { isBotsExperimentEnabled } from '../bots/gate';
import { readBotPrimary } from '../bots/primary-chat';
import {
  notifyBotMonitorsWritten,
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
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { logMainProcessInfo, logMainProcessWarn } from './main-process-logging';
import { botProposalsLogic } from './bot-proposals-lazy';
import { isErrnoException } from './type-guards';
import type { BotApprovalNoticeDelivery } from '@canopy/core-runtime/node/bots/approval-notices';
import type { BotApprovalStore } from '@canopy/core-runtime/node/bots/approval-store';
import {
  getBotApprovalsFilePath,
  getBotModeExceptionsFilePath,
  getBotMonitorsFilePath,
  getBotProposalsFilePath,
  getBotTaskResultsFilePath,
  getDataDir,
} from './paths';
import {
  ensureDaemonPipelineOwnerSettlement,
  onDaemonPipelineOwnerClosed,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';

/**
 * Electron main's core-daemon route for Slices B1 & B2 (`core.bots.*`, CAN-9910):
 * - B1: registry CRUD, placement, bot settings, bot home, and `core.bots.events`.
 * - B2: bot monitors (`list`, `start`, `stop`, `notify`), proposals (`create`,
 *   `get`, `answer`), and background task-result delivery.
 *
 * - Reads (`core.bots.list`, `core.bots.get`, `core.bots.monitors.list`) and
 *   narrow peer writes (`core.bots.placement.*`, `core.bots.monitors.stop`) run
 *   over main's proven desktop peer session (`ElectronDaemonClient`).
 * - Registry mutations, settings, monitor start/notify, proposal operations,
 *   and `core.bots.events` run over main's proven owner session
 *   (`ElectronDaemonOwnerClient`).
 * - Cross-lane callbacks (`owner.bots.*`) arrive on `worker.pipeline.hostRequests`
 *   in scope `core:bots` and execute in Electron main until chat and automations
 *   move to the daemon.
 * - A desktop that is not the spawned daemon's proven peer or owner (one that
 *   only attached, on any OS), a daemon that doesn't serve the operation and
 *   an unknown host answer before send from `@canopy/core-runtime/node/bots`.
 *   A daemon outage (latched, unreachable, connection lost) refuses this
 *   computer's own window with `unavailable` (CAN-9913); other B1 readers,
 *   such as Remote Control, still read in process then.
 *   Writes never fall back after they are sent.
 */

/**
 * Which hosts route B1 & B2 `core.bots.*` operations to `core-daemon`. Windows
 * main is the spawned daemon's proven peer and owner since CAN-5771 D19 mints
 * its owner credential on every OS, and a Windows desktop that only attached
 * takes the owner over by pipe token (CAN-6986), so B2 monitors and owed
 * deliveries resume there as on POSIX (CAN-9910).
 */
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

/**
 * A live daemon offered no owner claim (a desktop that only attached). It is
 * no outage, so shared health never latches on it (CAN-9913): B2 stays on
 * main's fallback and the window answers in process, as when latched before,
 * without re-running owner settlement on each call. Cleared when the service
 * is reached again or offers the claim; a re-probe sets it again while still
 * unsupported.
 */
let ownerClaimUnsupported = false;

function daemonBotsUnserved(): boolean {
  return ownerClaimUnsupported || getElectronDaemonHealth().isLatched();
}

function selectDaemonBotsRoute(): boolean {
  return isDaemonBotsHost() && !daemonBotsUnserved();
}

let routeLifetime = new AbortController();
/**
 * Latched once `core-daemon` has served a B2 operation in this process so
 * transient daemon disconnects never open a second local writer on the B2
 * JSON files (`bot-monitors.json`, `bot-proposals.json`, `bot-task-results.json`).
 */
let daemonB2Owned = false;
/**
 * Active per-call Bot-effect admission assertions keyed by opaque UUID token,
 * verified synchronously by `core-daemon` via `owner.bots.proposal.checkAdmission`
 * at the daemon write boundary (before recording and before standing auto-apply).
 */
const activeProposalAdmissions = new Map<
  string,
  { readonly assertCurrent?: () => true; readonly signal?: AbortSignal }
>();
let instructionChangesSingleton: BotInstructionsChatChanges | null = null;

/** Instructions changes the person asked for in a Bot's chat (CAN-8696). */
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

function canUseFallbackB2(): boolean {
  const platform = hostPlatform();
  if (platform === null || DAEMON_BOTS_PLATFORMS[platform] !== true) {
    return true;
  }
  return !daemonB2Owned && daemonBotsUnserved();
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
const LABS_CHOICES_RELATIVE_PATH = [
  'labs-experiments',
  'choices.json',
] as const;

let queuedBotsGate: {
  generation?: string;
  readonly dataDir: string;
  readonly enabled: boolean;
} | null = null;
let botsGateSyncQueue: Promise<boolean> = Promise.resolve(true);
let stopLabsGateSync: (() => void) | null = null;

// A new queue entry invalidates the previous acknowledgement immediately,
// including an off/on cycle whose writes have not yet reached disk.
export function isCurrentBotsGateGeneration(generation: string): boolean {
  return (
    stopLabsGateSync !== null &&
    queuedBotsGate?.generation === generation &&
    queuedBotsGate.enabled &&
    queuedBotsGate.dataDir === getDataDir() &&
    isBotsExperimentEnabled()
  );
}

/** Join the registry mirror queue and open the live commit check before send. */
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

function syncBotsGateForDaemon(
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
  // If a `true` write is already queued/in-flight for this dataDir, immediately
  // enqueue `false` behind it so the in-flight `true` write cannot land last.
  if (
    queuedBotsGate !== null &&
    queuedBotsGate.dataDir === dataDir &&
    queuedBotsGate.enabled === true
  ) {
    await syncBotsGateForDaemon(false);
    return;
  }
  // Chain existence checks after any settled queue work so an in-flight write
  // cannot overtake our stat check. Also write `enabled: false` when
  // `choices.json` exists so a stale per-account choice cannot fail open in
  // core-daemon when main has Bots disabled.
  await botsGateSyncQueue.catch(() => false);
  const effectivePath = join(dataDir, ...BOTS_EFFECTIVE_GATE_RELATIVE_PATH);
  const choicesPath = join(dataDir, ...LABS_CHOICES_RELATIVE_PATH);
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
  } catch {
    // Unit tests or early startup may run without LabsExperimentsService initialized.
  }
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
    // Preserve definite protocol refusals (e.g. revisionConflict, nameConflict)
    // even if the daemon connection drops right after sending the refusal.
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

// ---------------------------------------------------------------------------
// Shared Electron-main helpers for owner hostRequests & offline fallback
// ---------------------------------------------------------------------------

function logBotsWarn(message: string, error?: unknown): void {
  logMainProcessWarn(`[bots] ${message}`, error);
}

interface TaskResultChatStatePort {
  turnOpeningAndReplies(input: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    userMessageId: string;
  }): Promise<{
    opening: PersistedChatMessage;
    replies: readonly PersistedChatMessage[];
  } | null>;
  consumeTranscript<T>(
    scope: { projectId: string; worktreeId: string },
    chatId: string,
    includeStored: boolean,
    consumer: (rows: AsyncIterable<PersistedChatMessage>) => Promise<T>,
  ): Promise<T>;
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

async function readLivePrimaryInMain(
  botId: BotId,
): Promise<BotMonitorDestination | null> {
  const { ensureBotRegistryLoaded } =
    await import('../project-discovery/bots/registry');
  await ensureBotRegistryLoaded();
  const record = getBotRegistryStore()
    .snapshot()
    .find((candidate) => candidate.botId === botId);
  if (record === undefined || botArchiveLifecycle(record) !== 'active')
    return null;
  const primary = readBotPrimary(botId);
  return primary === null
    ? null
    : {
        projectId: primary.projectId,
        worktreeId: primary.scopeId,
        chatId: primary.chatId,
      };
}

function messageTextOf(message: PersistedChatMessage): string {
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter((value) => value.length > 0)
    .join('\n\n')
    .trim();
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
  } catch {
    /* Display only. */
  }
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
  } catch {
    /* Display only. */
  }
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

async function readFullTaskResultReplyText(
  source: ChatStorage,
  replyId: string,
): Promise<string> {
  const chatState = await loadChatStateService();
  const full = await chatState.consumeTranscript(
    { projectId: source.projectId, worktreeId: source.worktreeId },
    source.chatId,
    true,
    async (rows) => {
      let found: PersistedChatMessage | null = null;
      for await (const row of rows) if (row.id === replyId) found = row;
      return found;
    },
  );
  return full ? messageTextOf(full) : '';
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

// ---------------------------------------------------------------------------
// In-process fallback context (an unreachable or latched daemon, mocked unit
// tests); every OS routes to core-daemon (`DAEMON_BOTS_PLATFORMS`)
// ---------------------------------------------------------------------------

interface FallbackB2Context {
  readonly monitorService: BotMonitorService;
  readonly proposalService: BotProposalService;
  readonly proposalNotices: BotProposalNoticeDelivery;
  readonly taskResultDelivery: BotTaskResultDelivery;
}

let fallbackB2: FallbackB2Context | null = null;
let fallbackProposalStore: BotProposalStore | null = null;
let fallbackDisposeInFlight: Promise<void> | null = null;
let fallbackDeliveriesResumed = false;
let fallbackResumeInFlight = false;
let botDeliveriesStartupUnlocked = false;
let stopBotHealthListener: (() => void) | null = null;

function disposeFallbackB2(): Promise<void> {
  const active = fallbackB2;
  fallbackB2 = null;
  fallbackDeliveriesResumed = false;
  fallbackResumeInFlight = false;
  // CAN-10157 approvals are cached apart from the B2 context. Drop the cache
  // (a reset or takeover never reuses its file path) and drain its queued
  // notice flushes in the same bound, so the daemon re-sends none of them.
  const approvals = fallbackApprovals;
  fallbackApprovals = null;
  if (active === null && approvals === null) {
    return fallbackDisposeInFlight ?? Promise.resolve();
  }
  const previous = fallbackDisposeInFlight ?? Promise.resolve();
  const drain = previous.then(async () => {
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([
          active?.monitorService.flushAll(),
          active?.proposalNotices.flush(),
          approvals?.then((fallback) => fallback.notices.flush()),
        ]),
        new Promise<void>((resolve) => {
          flushTimer = setTimeout(resolve, 1500);
          flushTimer.unref?.();
        }),
      ]);
    } finally {
      if (flushTimer !== undefined) clearTimeout(flushTimer);
    }
    if (active === null) return;
    active.monitorService.dispose();
    await active.taskResultDelivery.handoffDispose().catch(() => undefined);
  });
  const tracked = drain.finally(() => {
    if (fallbackDisposeInFlight === tracked) {
      fallbackDisposeInFlight = null;
    }
  });
  fallbackDisposeInFlight = tracked;
  return tracked;
}

/**
 * The Bot's saved record, or null when it is deleted: its record says so
 * (CAN-9952). Throws when the registry shows no record. A failed read leaves
 * only the default Bot, even after a reload that keeps the store `loaded`,
 * so a missing record never proves the Bot is gone. A Bot purged after its
 * retention reads the same way, and its brief stays owed until its deadline.
 */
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

/**
 * CAN-9952: a new Bot's brief goes to its Primary chat as a bots.send_message
 * from the proposing chat, under the proposal's fixed IDs, so its sender is
 * that chat and a replay finds the first send's receipt. Deferred: the send
 * path imports much of main.
 */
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
        logBotsWarn(`A new Bot's brief was refused (${error.code})`, error);
        return 'refused';
      }
      throw error;
    }
  },
  held: async (brief: BotProposalBrief) => {
    const { agentSendHeld } =
      await import('../agent-messaging/send-orchestration');
    if (!isBotsExperimentEnabled())
      throw new Error('Bots are off; the brief cannot be checked.');
    const bot = await savedBotForBrief(brief.botId);
    if (bot === null || bot.primaryChatId === null) return false;
    return agentSendHeld(
      {
        projectId: projectIdForBotId(bot.botId),
        worktreeId: BOT_PRIMARY_SCOPE_ID,
        chatId: bot.primaryChatId,
      },
      brief.ids,
    );
  },
};

const ACCEPT_BRIEF_FLUSH_WAIT_MS = 10_000;

function resumeFallbackBotDeliveriesOnce(): void {
  if (
    !botDeliveriesStartupUnlocked ||
    fallbackDeliveriesResumed ||
    fallbackResumeInFlight ||
    selectDaemonBotsRoute()
  ) {
    return;
  }
  let ctx: FallbackB2Context;
  try {
    ctx = getFallbackB2Context();
  } catch (error) {
    // CAN-10058: the context loads the proposals file first. If that fails,
    // the rest of startup unlock still runs and the next trigger tries again.
    logBotsWarn('Owed Bot deliveries could not be resumed.', error);
    return;
  }
  fallbackResumeInFlight = true;
  void flushFallbackBotApprovalNotices();
  void Promise.all([
    ctx.proposalNotices.flush().catch((error: unknown) => {
      logBotsWarn('Owed proposal notices could not be flushed.', error);
    }),
    ctx.taskResultDelivery.resume().catch((error: unknown) => {
      logBotsWarn('Owed task results could not be resumed.', error);
      throw error;
    }),
  ])
    .then(() => {
      if (fallbackB2 === ctx && !daemonB2Owned) {
        fallbackDeliveriesResumed = true;
      }
    })
    .catch(() => undefined)
    .finally(() => {
      fallbackResumeInFlight = false;
    });
}

function getFallbackB2Context(): FallbackB2Context {
  if (fallbackB2 !== null) return fallbackB2;
  // Load the proposals file before building anything, so a failed load
  // leaves nothing half-built (CAN-10058).
  const {
    createBotProposalNoticeDelivery,
    createBotProposalService,
    newBotProposalId,
  } = botProposalsLogic();
  const monitorStore = createBotMonitorStore({
    filePath: getBotMonitorsFilePath(),
    now: (): Date => new Date(),
    isEnabled: isBotsExperimentEnabled,
    log: logBotsWarn,
    onWritten: notifyBotMonitorsWritten,
  });
  const monitorService = createBotMonitorService({
    store: monitorStore,
    isEnabled: isBotsExperimentEnabled,
    readLivePrimary: readLivePrimaryInMain,
    sameProject: (monitorProjectId, scopeProjectId) =>
      monitorProjectId === scopeProjectId ||
      resolveCoworkWorkspaceId(monitorProjectId) === scopeProjectId,
    deliver: async (batch) => {
      const { deliverGeneratedWatcherMessageToChat } =
        await import('../services/watcher-chat-delivery');
      await deliverGeneratedWatcherMessageToChat(
        botMonitorBatchMessage(
          batch,
          {
            displayName: BRAND.displayName,
            toolNamespace: BRAND.tools.namespace,
          },
          `bot-monitor-${randomUUID()}`,
        ),
      );
    },
    schedule: (run, ms) => {
      const timer = setTimeout(run, ms);
      timer.unref?.();
      return {
        cancel: (): void => {
          clearTimeout(timer);
        },
      };
    },
    log: logBotsWarn,
  });

  const proposalStore = getFallbackBotProposalStore();
  const wakeChecks: BotWakeCheckIo = {
    read: async (automationId, botId) => {
      const { getAutomationsService } = await import('../automations/service');
      return getAutomationsService().readBotWakeCheckRoutine(
        automationId,
        botId,
      );
    },
    write: async (change, admit) => {
      const { getAutomationsService } = await import('../automations/service');
      return getAutomationsService().writeBotWakeCheck(change, admit);
    },
  };
  const proposalService = createBotProposalService({
    store: proposalStore,
    isEnabled: isBotsExperimentEnabled,
    newProposalId: newBotProposalId,
    readVisibleBots: () => getBotVisibility().readVisibleBots(),
    proposerProjectIds: async (proposer) =>
      new Set(
        (await readProposerAuthorizedProjects(proposer)).map(
          (project) => project.projectId,
        ),
      ),
    readChatArchived: readMainChatArchived,
    runtime: (): BotProposalRuntime => ({
      query: async (method, params, options) => {
        const { getDesktopCanopyRuntime } =
          await import('../canopy-runtime/desktop-runtime-access');
        return getDesktopCanopyRuntime().query(method, params, options);
      },
      instruction: async (method, params, options) => {
        const { getDesktopCanopyRuntime } =
          await import('../canopy-runtime/desktop-runtime-access');
        const key = options.metadata?.idempotencyKey ?? randomUUID();
        if (method === 'core.bots.create') {
          return getDesktopCanopyRuntime().instruction(
            'core.bots.create',
            {
              ...BotCreateParamsSchema.parse(params),
              _meta: { idempotencyKey: key },
            },
            options,
          );
        }
        if (method === 'core.bots.update') {
          return getDesktopCanopyRuntime().instruction(
            'core.bots.update',
            {
              ...BotUpdateParamsSchema.parse(params),
              _meta: { idempotencyKey: key },
            },
            options,
          );
        }
        return getDesktopCanopyRuntime().instruction(
          'core.bots.pins.set',
          {
            ...BotSetPinsParamsSchema.parse(params),
            _meta: { idempotencyKey: key },
          },
          options,
        );
      },
    }),
    instructions: {
      read: (botId) => readBotInstructions(botId),
      save: (botId, request) => saveBotInstructions(botId, request),
    },
    onInstructionsChanged: (botId) => markBotSessionsChangedInMain(botId),
    wakeChecks,
    isUnattendedTurn: async (proposer) => {
      const { isRunningAutomationTurn } =
        await import('../automations/schedule-mutation-policy');
      return isRunningAutomationTurn(proposer);
    },
    botRunsElevatedRoutine: async (botId) => {
      const { getAutomationsService } = await import('../automations/service');
      return getAutomationsService().botRunsElevatedRoutine(botId);
    },
    whileNoElevatedRoutine: async (botId, save) => {
      const { getAutomationsService } = await import('../automations/service');
      return getAutomationsService().whileNoElevatedRoutine(botId, save);
    },
  });

  const proposalNotices = createBotProposalNoticeDelivery({
    store: proposalStore,
    deliver: async (message) => {
      const { deliverGeneratedWatcherMessageToChat } =
        await import('../services/watcher-chat-delivery');
      return deliverGeneratedWatcherMessageToChat(message, {
        canDeliver: isBotsExperimentEnabled,
      });
    },
    briefs: BOT_PROPOSAL_BRIEFS,
    brand: {
      displayName: BRAND.displayName,
      toolNamespace: BRAND.tools.namespace,
    },
    log: logBotsWarn,
  });

  const taskResultDelivery = createBotTaskResultDelivery({
    readTurn: async (source, userMessageId) => {
      const chatState = await loadChatStateService();
      return chatState.turnOpeningAndReplies({
        projectId: source.projectId,
        worktreeId: source.worktreeId,
        chatId: source.chatId,
        userMessageId,
      });
    },
    readReplyText: async (source, reply: TaskResultChatMessage) => {
      const inline = reply.blocks
        .map((block) =>
          block.type === 'text' && typeof block.text === 'string'
            ? block.text
            : '',
        )
        .filter((value) => value.length > 0)
        .join('\n\n')
        .trim();
      const restored = await readFullTaskResultReplyText(source, reply.id);
      return restored.length > 0 ? restored : inline;
    },
    botAvailable: async (botProjectId) => {
      try {
        const { assertBotTurnHomeAvailable } = await import('../bots/bot-home');
        await assertBotTurnHomeAvailable(botProjectId);
        return true;
      } catch (error) {
        const { BotHomeUnavailableError } = await import('../bots/bot-home');
        if (error instanceof BotHomeUnavailableError) return false;
        throw error;
      }
    },
    appendPayload: appendTaskResultMessageInMain,
    loadLedger: async () => {
      try {
        return await readFile(getBotTaskResultsFilePath(), 'utf8');
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        )
          return null;
        throw error;
      }
    },
    saveLedger: async (contents) => {
      await writeFileAtomically(getBotTaskResultsFilePath(), contents, {
        mode: 0o600,
        durable: true,
      });
    },
    withLedgerLock: (work) =>
      withBotRegistryFileLock(getBotTaskResultsFilePath(), work),
    now: () => Date.now(),
    setTimer: (callback, ms) => {
      const timer = setTimeout(callback, ms);
      timer.unref?.();
      return {
        cancel: (): void => {
          clearTimeout(timer);
        },
      };
    },
    log: logBotsWarn,
  });

  fallbackB2 = {
    monitorService,
    proposalService,
    proposalNotices,
    taskResultDelivery,
  };
  return fallbackB2;
}

/** Exposes fallback monitor service for tests (e.g. `worktree-create-capture`). */
export function getFallbackBotMonitorService(): BotMonitorService {
  return getFallbackB2Context().monitorService;
}

/** Exposes fallback proposal notice delivery for tests (CAN-9952). */
export function getFallbackBotProposalNoticeDelivery(): BotProposalNoticeDelivery {
  return getFallbackB2Context().proposalNotices;
}

/** Exposes fallback proposal service for tests (CAN-9953). */
export function getFallbackBotProposalService(): BotProposalService {
  return getFallbackB2Context().proposalService;
}

/**
 * CAN-9953: this process's handle on the proposal store's files, for the
 * Always allow switch and the undo of routine changes: routines live in
 * Electron main. The daemon's store and this one take the same file lock.
 * Kept apart from the fallback services, so using it starts and hands over
 * none of them while a daemon owns Bots.
 */
export function getFallbackBotProposalStore(): BotProposalStore {
  return (fallbackProposalStore ??= createBotProposalStore({
    filePath: getBotProposalsFilePath(),
    now: (): Date => new Date(),
    isEnabled: isBotsExperimentEnabled,
    log: logBotsWarn,
  }));
}

// ---------------------------------------------------------------------------
// Owner host-request handler for `owner.bots.*` (scope `core:bots`)
// ---------------------------------------------------------------------------

/**
 * CAN-9953: how long main holds the routines for a daemon's save. The daemon
 * hands nothing over in the last five seconds, and one that died is not
 * waited for.
 */
const PLAIN_ROUTINES_HOLD_MS = 15_000;
const plainRoutineHolds = new Map<string, () => void>();

/**
 * The daemon's `owner.bots.proposal.plainRoutines`: `hold` keeps the routines'
 * queue until `release` names the same hold or the limit passes. False, with
 * nothing held, when the Bot runs an elevated routine.
 */
export async function answerPlainRoutines(
  request: { botId: BotId; holdId: string; op: 'hold' | 'release' },
  limitMs = PLAIN_ROUTINES_HOLD_MS,
): Promise<boolean> {
  const { botId, holdId, op } = request;
  if (op === 'release') {
    plainRoutineHolds.get(holdId)?.();
    return false;
  }
  // Before the first wait, so a release never arrives unknown.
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
  /** Stops core-daemon already committed or rolled back. */
  readonly settled: Set<number>;
  timer?: ReturnType<typeof setTimeout>;
  /** Registry reads that failed while settling. */
  misses: number;
}

// The activity stops core-daemon opened for each Bot's archive (`begin`).
// After `end` they are kept briefly, so channel-racing rollbacks still find
// them. Stops the daemon left open, because it went away mid-archive or never
// sent `end`, are settled here from the Bot's saved state.
const archiveStops = new Map<string, ArchiveStopsEntry>();
const ARCHIVE_STOPS_POST_END_TTL_MS = 60_000;
const ARCHIVE_STOPS_MAX_TTL_MS = 300_000;
const ARCHIVE_STOPS_SETTLE_MISSES = 5;

function settleArchiveStopsLater(entry: ArchiveStopsEntry, ms: number): void {
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => void settleArchiveStops(entry), ms);
  entry.timer.unref?.();
}

/**
 * Settles the stops core-daemon left open. A Bot whose saved record is
 * archived or deleted keeps its stops (commit); any other Bot is active again
 * after the daemon's startup recovery, so its queued messages are released and
 * its schedules turned back on (rollback, last stop first). An unreadable
 * registry retries later and never guesses.
 */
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

/** core-daemon's owner connection dropped: settle every archive it left open. */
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

const botOwnerHandler = async (
  envelope: WorkerPipelineHostRequest,
): Promise<DaemonPipelineOwnerAnswer> => {
  const req = envelope.request;
  try {
    switch (req.action) {
      case 'owner.bots.provisionPrimary': {
        const { provisionBotPrimary } =
          await import('../bots/primary-provisioning');
        await provisionBotPrimary(req.botId);
        return ownerOk({ kind: 'bots.provisionPrimary' });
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
        const { deliverGeneratedWatcherMessageToChat } =
          await import('../services/watcher-chat-delivery');
        const outcome = await deliverGeneratedWatcherMessageToChat(
          req.message,
          { canDeliver: isBotsExperimentEnabled },
        );
        return ownerOk({ kind: 'bots.deliverWatcherMessage', outcome });
      }
      case 'owner.bots.proposerProjects': {
        if (!isBotsExperimentEnabled())
          return ownerFailure(BOTS_DISABLED_OWNER_MESSAGE);
        const projects = await readProposerAuthorizedProjects(req.proposer);
        return ownerOk({ kind: 'bots.proposerProjects', projects });
      }
      case 'owner.bots.sharedUpdates.seen': {
        // Rule R3 (CAN-9910 B4a): main's checker holds what this computer
        // read from the share; null while Bots is off or nothing was read.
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
      // CAN-9910 B4b: Review needs the share's document and the copy's own
      // files, so main makes it; core-daemon records what it read. With
      // Bots off, the review says so and reads nothing.
      case 'owner.bots.sharedUpdates.review': {
        const { reviewSharedBotUpdateForDaemon } =
          await import('../bots/share/main-bot-update');
        return ownerOk({
          kind: 'bots.sharedUpdates.review',
          ...(await reviewSharedBotUpdateForDaemon(req.botId)),
        });
      }
      // The owner cloud transport (CAN-9910 B4b): main keeps the cloud
      // credential and reads the share for core-daemon's update check.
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
        const chatState = await loadChatStateService();
        const turn = await chatState.turnOpeningAndReplies({
          projectId: req.source.projectId,
          worktreeId: req.source.worktreeId,
          chatId: req.source.chatId,
          userMessageId: req.userMessageId,
        });
        if (turn === null) {
          return ownerOk({ kind: 'bots.taskResult.readTurn', turn: null });
        }
        const agentSent = turn.opening.agentSent;
        const sender =
          agentSent && !('kind' in agentSent) ? agentSent.sender : null;
        const openingBotSender =
          sender && sender.kind === 'bot' && isBotId(sender.botId)
            ? {
                botId: sender.botId,
                taskId: sender.taskId,
                chatId: sender.chatId,
              }
            : null;
        return ownerOk({
          kind: 'bots.taskResult.readTurn',
          turn: {
            openingBotSender,
            replies: turn.replies.map((reply) => ({
              id: reply.id,
              role: reply.role,
              ...(reply.parentToolUseId
                ? { parentToolUseId: reply.parentToolUseId }
                : {}),
              ...(reply.parentBlockId
                ? { parentBlockId: reply.parentBlockId }
                : {}),
              ...(reply.silent !== undefined ? { silent: reply.silent } : {}),
              text: messageTextOf(reply),
              hasStoredText: reply.blocks.some(
                (block) => block.type === 'text' && block.textRef !== undefined,
              ),
            })),
          },
        });
      }
      case 'owner.bots.taskResult.readReplyText': {
        if (!isBotsExperimentEnabled()) {
          return ownerOk({ kind: 'bots.taskResult.readReplyText', text: '' });
        }
        const text = await readFullTaskResultReplyText(req.source, req.replyId);
        return ownerOk({ kind: 'bots.taskResult.readReplyText', text });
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
          // A new attempt replaces one the daemon abandoned: settle it first.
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
            // Keep briefly so channel-racing rollbacks can still find their stops.
            settleArchiveStopsLater(entry, ARCHIVE_STOPS_POST_END_TTL_MS);
          }
          return done();
        }
        const stop = entry?.stops[req.index];
        if (req.step === 'commit' || req.step === 'rollback')
          entry?.settled.add(req.index);
        if (req.step === 'rollback') {
          // `end` may have released the stops already: nothing to roll back.
          await stop?.rollback();
          return done();
        }
        if (!stop) return ownerFailure('No archive stop found for this Bot.');
        if (req.step === 'count') return done(await stop.count());
        await (req.step === 'stop' ? stop.stop() : stop.commit());
        return done();
      }
      // core-daemon's deletion owner reaches main's chats, Tasks, schedules,
      // archive and files through the host the in-process owner uses, on the
      // Bot's own project only.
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
          // CAN-9594: the Bot's share, in the share IPC's per-Bot queue.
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
                    // Within the answer's bound; never empty.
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
              // `readOnly: true` stat-reloads `bots.json` from disk under the
              // store serializer so main never checks a stale snapshot.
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
  }
};

async function latchDaemonB2Owned(): Promise<void> {
  daemonB2Owned = true;
  await disposeFallbackB2();
}

async function openOwnerSettlementAndLatchB2(): Promise<void> {
  try {
    const client = await getOwnerClient();
    if (client.manifest.has('operations', 'core.bots.monitors.notify')) {
      // Flush and dispose any pre-latch fallback before opening owner
      // settlement so core-daemon's onOwnerSubscribed resume sees every
      // handed-off task result with no dual-writer overlap.
      await latchDaemonB2Owned();
    }
  } catch {
    // Manifest probe is best-effort; owner settlement and first B2 call also latch.
  }
  await ensureDaemonPipelineOwnerSettlement();
}

/**
 * Opens owner settlement. An outage before the send is noted: an owner claim
 * the live daemon doesn't offer sets the Bots flag, never shared health; an
 * unreachable owner latches it. Owed deliveries then resume on fallback while
 * the daemon doesn't own B2.
 */
function settleOwnerOrResumeFallback(): void {
  void openOwnerSettlementAndLatchB2().catch((error: unknown) => {
    if (isPreSendDaemonUnavailable(error)) notePreSendFallback(error);
    if (canUseFallbackB2()) resumeFallbackBotDeliveriesOnce();
  });
}

function startBotOwnerDeliveryConnection(): void {
  if (!isBotsExperimentEnabled() || !botDeliveriesStartupUnlocked) return;
  if (selectDaemonBotsRoute()) {
    settleOwnerOrResumeFallback();
  } else if (canUseFallbackB2()) {
    resumeFallbackBotDeliveriesOnce();
  }
}

/**
 * Releases background Bot notice flushing and owed task-result delivery once
 * Electron main has finished workspace migrations and interrupted-work recovery
 * (`notifyStartupUnlocked()`).
 */
export function notifyBotDeliveriesStartupUnlocked(): void {
  if (botDeliveriesStartupUnlocked) return;
  botDeliveriesStartupUnlocked = true;
  startBotOwnerDeliveryConnection();
}

/**
 * Registers Electron main's handler for `core:bots` owner requests
 * (`owner.bots.*`) on the shared daemon owner channel.
 * Idempotent and safe to call at startup or before the first daemon Bot write.
 */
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
      if (status.state === 'ok') ownerClaimUnsupported = false;
      if (status.state === 'ok' && selectDaemonBotsRoute()) {
        // Probe the owner manifest before latching single-writer ownership so
        // an older daemon without B2 operations does not disable fallback.
        settleOwnerOrResumeFallback();
      } else if (canUseFallbackB2()) {
        resumeFallbackBotDeliveriesOnce();
      }
    },
  );
  if (botDeliveriesStartupUnlocked) {
    startBotOwnerDeliveryConnection();
  }
}

/**
 * Tears down the daemon Bots route during app shutdown: aborts route lifetime,
 * closes the shared `core.bots.events` stream and reconnect timer, detaches the
 * Labs snapshot and health listeners, disposes fallback timers, and unregisters
 * the `core:bots` owner handler.
 */
export function disposeDaemonBotsRoute(): Promise<void> {
  routeLifetime.abort();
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
  return disposeFallbackB2();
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

// ---------------------------------------------------------------------------
// 10 B1 daemon-routed operations
// ---------------------------------------------------------------------------

interface DaemonBotsClientShape {
  readonly signal: AbortSignal;
  readonly manifest: {
    has(kind: 'operations', name: string): boolean;
    readonly schemaRevisions?: ReadonlyMap<string, number>;
  };
}

/** The client's connection dropped while the route lives; noted if so. */
function lostConnection(client: DaemonBotsClientShape): boolean {
  if (!client.signal.aborted || routeLifetime.signal.aborted) return false;
  getElectronDaemonHealth().noteFallback('bots', 'connection_lost');
  return true;
}

/** Whether `error` of a call on `client` is a daemon outage; noted if so. */
function noteDaemonOutage(
  client: DaemonBotsClientShape,
  error: unknown,
): boolean {
  if (lostConnection(client)) return true;
  if (!isPreSendDaemonUnavailable(error)) return false;
  notePreSendFallback(error);
  return true;
}

/**
 * A daemon outage before the send (CAN-9913, Ruling 17:00 Dec 11 option (b)):
 * a typed refusal, so this computer's own window never reads or writes the
 * Bot registry in process. Nothing was sent, so it is retried as a new
 * request (`never`, as the gate mirror's refusal): the runtime answers a
 * keyed `same_request` as possibly written. The outage is still noted, so
 * the background service warning and its Try again show.
 */
function botsDaemonUnavailable(): Promise<never> {
  return Promise.reject(
    botsStorageUnavailable('Bots isn’t available right now. Try again.'),
  );
}

/**
 * Opens the daemon client for `operation`: `true` answers in process (an
 * unknown host, a daemon that doesn't serve it, or a live daemon that offers
 * no owner claim, as on a desktop that only attached), `false` is an outage
 * before the send. While that claim is flagged unsupported, an owner call
 * first probes the owner session alone: settlement runs again only once the
 * claim is offered, and an unreachable owner still refuses.
 */
async function openDaemonBotsClient<Client extends DaemonBotsClientShape>(
  acquireClient: () => Promise<Client>,
  operation: string,
): Promise<Client | boolean> {
  if (!isDaemonBotsHost()) return true;
  if (getElectronDaemonHealth().isLatched()) return false;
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
    // Attach tags that live daemon start_failed; it is no outage.
    return isDaemonOwnerClaimUnsupported(error);
  }
  return client.manifest.has('operations', operation) ? client : true;
}

/**
 * A read over core-daemon. An outage refuses when `failClosed` (this
 * computer's own window, CAN-9913); any other caller, such as Remote
 * Control, reads in process as before.
 */
async function runDaemonRead<Client extends DaemonBotsClientShape, Result>(
  acquireClient: () => Promise<Client>,
  operation: string,
  invoke: (client: Client) => Promise<Result>,
  inProcess: () => Promise<Result>,
  failClosed: boolean,
): Promise<Result> {
  const onUnavailable = failClosed ? botsDaemonUnavailable : inProcess;
  const client = await openDaemonBotsClient(acquireClient, operation);
  if (client === true) return inProcess();
  if (
    client === false ||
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
    'Bots could not save the Labs setting the background service reads. Try again.',
  );
}

/**
 * Mirrors main's live Labs gate into `bots-effective.json` before a daemon
 * write, so the daemon never decides on a stale gate. A failed mirror is
 * retried once, then refused before anything is sent: the daemon stays the
 * Bot registry's one writer, and the person retries the change.
 */
async function requireBotsGateMirroredForWrite(): Promise<void> {
  if (await syncBotsGateForDaemon(isBotsExperimentEnabled())) return;
  // One retry, after a short pause for a transient disk or lock hiccup.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, BOTS_GATE_MIRROR_RETRY_MS);
  });
  if (await syncBotsGateForDaemon(isBotsExperimentEnabled())) return;
  throw botsGateMirrorFailed();
}

/**
 * A write over core-daemon. Every caller is this computer's own window, so
 * an outage before the send answers `onUnavailable`, a typed refusal by
 * default (CAN-9913): main never writes the Bot registry in process then.
 * A sent write never falls back.
 */
async function runDaemonWrite<Client extends DaemonBotsClientShape, Result>(
  acquireClient: () => Promise<Client>,
  operation: string,
  keyed: boolean,
  invoke: (client: Client) => Promise<Result>,
  inProcess: () => Promise<Result>,
  /** `null`: a write no listener needs to hear about. */
  onSuccessEvent: BotEventsItem | null,
  onUnavailable: () => Promise<Result> = botsDaemonUnavailable,
): Promise<Result> {
  const client = await openDaemonBotsClient(acquireClient, operation);
  if (client === true) return inProcess();
  if (client === false) return onUnavailable();
  // A failed mirror of the Labs gate never falls back in process: that made
  // Electron main a Bot registry writer again on a disk hiccup (#12844 audit).
  await requireBotsGateMirroredForWrite();
  if (lostConnection(client)) return onUnavailable();
  let result: Result;
  try {
    result = await invoke(client);
  } catch (error) {
    throw toPostSendWriteError(error, client.signal.aborted, keyed);
  }
  if (sharedEventsStream === null && onSuccessEvent !== null)
    emitLocalBotEvent(onSuccessEvent);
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

export function listBotsInDaemon(
  inProcess: () => Promise<BotListResult>,
  failClosed: boolean,
): Promise<BotListResult> {
  return runDaemonRead(
    getPeerClient,
    'core.bots.list',
    (client) => client.query('core.bots.list', {}),
    inProcess,
    failClosed,
  );
}

export function getBotInDaemon(
  params: BotGetParams,
  inProcess: () => Promise<BotResult>,
  failClosed: boolean,
): Promise<BotResult> {
  return runDaemonRead(
    getPeerClient,
    'core.bots.get',
    (client) => client.query('core.bots.get', params),
    inProcess,
    failClosed,
  );
}

export function updateBotPlacementInDaemon(
  params: BotPlacementUpdateParams,
  inProcess: () => Promise<BotResult>,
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
    inProcess,
    { kind: 'registry_changed' },
  );
}

export function setBotPlacementPinsInDaemon(
  params: BotPlacementPinsSetParams,
  inProcess: () => Promise<BotResult>,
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
    inProcess,
    { kind: 'registry_changed' },
  );
}

export function createBotInDaemon(
  params: BotCreateParams,
  inProcess: () => Promise<BotResult>,
  idempotencyKey?: string,
): Promise<BotResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.create',
    idempotencyKey !== undefined,
    (client) =>
      client.instruction(
        'core.bots.create',
        params,
        instructionCallOptions(client.signal, idempotencyKey),
      ),
    inProcess,
    { kind: 'registry_changed' },
  );
}

export function updateBotInDaemon(
  params: BotUpdateParams,
  inProcess: () => Promise<BotResult>,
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
    inProcess,
    { kind: 'registry_changed' },
  );
}

export function setBotPinsInDaemon(
  params: BotSetPinsParams,
  inProcess: () => Promise<BotResult>,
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
    inProcess,
    { kind: 'registry_changed' },
  );
}

export function getBotSettingsInDaemon(
  params: BotSettingsGetParams,
  inProcess: () => Promise<BotSettingsGetResult>,
): Promise<BotSettingsGetResult> {
  return runDaemonRead(
    getOwnerClient,
    'core.bots.settings.get',
    (client) => client.query('core.bots.settings.get', params),
    inProcess,
    true,
  );
}

export function saveBotSettingsInDaemon(
  params: BotSettingsSaveParams,
  inProcess: () => Promise<BotSettingsSaveResult>,
): Promise<BotSettingsSaveResult> {
  // Deliberately unkeyed: `core.bots.settings.save` carries no idempotency key
  // in its protocol contract (`instructions` uses optimistic CAS via
  // `expectedVersion`, and `retention`/`plugins` are idempotent full-value
  // overwrites where re-reading/re-saving recovers cleanly after a disconnect;
  // `botModeIntroSeen` is write-once, so a repeat keeps the first time and
  // answers `recorded: false`, which shows no second card, CAN-10161).
  return runDaemonWrite(
    getOwnerClient,
    'core.bots.settings.save',
    false,
    (client) =>
      client.instruction('core.bots.settings.save', params, {
        signal: client.signal,
      }),
    inProcess,
    // Recording the Autopilot card (CAN-10161) or Resume after usage limits
    // (CAN-10174) changes nothing a Bot session reads, so it never marks the
    // Bot's sessions for rebuilding.
    params.kind === 'botModeIntroSeen' ||
      params.kind === 'resumeAfterUsageLimits'
      ? null
      : { kind: 'settings_changed', botId: params.botId },
  );
}

function botPrimaryUnavailable(): CanopyOperationError {
  return botsStorageUnavailable(
    "The Bot's Primary chat could not be named. Try again.",
  );
}

/**
 * Names a Bot's Primary chat through `core-daemon` (CAN-9910), the Bot
 * registry's one writer: Primary provisioning's repair and the Primary
 * handoff. There is no in-process path. When the daemon cannot take the
 * write, it fails before anything is sent and the Primary repair runs again
 * the next time the Bot's Primary is needed. `assertCurrent` is the caller's
 * Bot effect admission, checked just before the write is sent; the daemon
 * fences the write on `expectedPrimaryRevision`.
 */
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
    // No fallback is taken, so none is noted in the daemon health record.
    if (isPreSendDaemonUnavailable(error)) throw botPrimaryUnavailable();
    throw toOperationError(error);
  }
  if (!client.manifest.has('operations', 'core.bots.primary.set'))
    throw botPrimaryUnavailable();
  await requireBotsGateMirroredForWrite();
  if (client.signal.aborted) throw botPrimaryUnavailable();
  // Main's admission (account epoch, Bot liveness, the Primary it expects)
  // is checked here, just before the send, and no longer under the registry
  // lock. The daemon re-checks the Primary revision, liveness, archive state
  // and the Labs gate under its lock; only an account switch landing between
  // this check and the commit is unfenced, and the Primary named then is
  // still the Bot's own.
  assertCurrent();
  let result: BotResult;
  try {
    result = await client.instruction('core.bots.primary.set', params, {
      signal: client.signal,
    });
  } catch (error) {
    throw toPostSendWriteError(error, client.signal.aborted, false);
  }
  if (sharedEventsStream === null) {
    emitLocalBotEvent({ kind: 'registry_changed' });
  }
  return result.bot;
}

// ---------------------------------------------------------------------------
// B3b daemon-routed operations (archive, unarchive, archive progress, delete)
// ---------------------------------------------------------------------------

/**
 * An archive's progress, read where the archive runs: core-daemon's archive
 * service once it serves `core.bots.archive`, over main's proven peer.
 */
export function readBotArchiveProgressInDaemon(
  params: BotArchiveProgressParams,
  inProcess: () => Promise<BotArchiveProgressResult>,
  failClosed: boolean,
): Promise<BotArchiveProgressResult> {
  return runDaemonRead(
    getPeerClient,
    'core.bots.archive.progress',
    (client) => client.query('core.bots.archive.progress', params),
    inProcess,
    failClosed,
  );
}

/**
 * Archive (BOTS-56) over main's proven owner session: core-daemon raises each
 * activity stop back to main as `owner.bots.archive.*`, so the owner handler
 * is registered and settled before the call. Converges, so a retry is safe.
 */
export function archiveBotInDaemon(
  params: BotArchiveParams,
  inProcess: () => Promise<BotArchiveResult>,
): Promise<BotArchiveResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.archive',
    false,
    (client) =>
      client.instruction('core.bots.archive', params, {
        signal: client.signal,
      }),
    inProcess,
    { kind: 'registry_changed' },
  );
}

/**
 * CAN-9910: an archive that stops sharing first, where core-daemon is the
 * share record's one writer: the daemon stops the share and archives in the
 * Bot's share queue. Sent only to a daemon that serves `core.bots.share.*`
 * (an older one takes `stopSharing` and ignores it); `refuse` answers
 * otherwise, before anything is sent, and when the daemon can't be reached.
 */
export function archiveBotStoppingShareInDaemon(
  botId: BotArchiveParams['botId'],
  refuse: () => Promise<BotArchiveResult>,
): Promise<BotArchiveResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.archive',
    false,
    async (client) => {
      // An older daemon would archive and leave the share live.
      if (!client.manifest.has('operations', 'core.bots.share.stop'))
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.bots.sharingNotStopped',
          message: BOT_ARCHIVE_SHARE_REFUSALS.sharing_not_stopped,
          details: { reason: 'sharing_not_stopped' },
          retry: { kind: 'never' },
        });
      return client.instruction(
        'core.bots.archive',
        { botId, stopSharing: true },
        { signal: client.signal },
      );
    },
    refuse,
    { kind: 'registry_changed' },
    refuse,
  );
}

/** Unarchive (BOTS-56) over main's proven owner session. Converges. */
export function unarchiveBotInDaemon(
  params: BotUnarchiveParams,
  inProcess: () => Promise<BotResult>,
): Promise<BotResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.unarchive',
    false,
    (client) =>
      client.instruction('core.bots.unarchive', params, {
        signal: client.signal,
      }),
    inProcess,
    { kind: 'registry_changed' },
  );
}

/**
 * Delete (BOTS-27) over main's proven owner session: core-daemon raises its
 * running-turn, Task, schedule and file steps back to main as
 * `owner.bots.delete.*`. Keyed, so a lost reply is retried with its key.
 */
export function deleteBotInDaemon(
  params: BotDeleteParams,
  inProcess: () => Promise<BotResult>,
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
    inProcess,
    { kind: 'registry_changed' },
  );
}

// ---------------------------------------------------------------------------
// B4a daemon-routed operations (shared Bots)
// ---------------------------------------------------------------------------

/**
 * Not now on a shared Bot's update (CAN-9910 B4a). core-daemon writes the
 * copy's `settings.json` and asks main, which read the share, which version
 * it read (`owner.bots.sharedUpdates.seen`), so the owner channel is
 * subscribed before the send. Unkeyed: dismissing a version again changes
 * nothing.
 */
export function dismissSharedBotUpdateInDaemon(
  params: BotSharedUpdateDismissParams,
  inProcess: () => Promise<BotSharedUpdateDismissResult>,
): Promise<BotSharedUpdateDismissResult> {
  return runDaemonWrite(
    getReadyOwnerClient,
    'core.bots.sharedUpdates.dismiss',
    false,
    (client) =>
      client.instruction('core.bots.sharedUpdates.dismiss', params, {
        signal: client.signal,
      }),
    inProcess,
    { kind: 'updates_changed', botId: params.botId },
  );
}

/**
 * CAN-9910: one Bot share call (`core.bots.share.*`) over main's proven
 * owner session. Sharing has one writer, core-daemon, so nothing falls back
 * in process: a daemon that can't be reached, or doesn't serve `operation`,
 * refuses the call before anything is sent. A call that was sent is never
 * retried here: a lost reply is settled by the next share read (rule S).
 */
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
  // The daemon checks the Labs gate it mirrors; never decide on a stale one.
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

/**
 * The update check of shared Bot copies (CAN-9910 B4b). core-daemon keeps
 * the checks and their cache, and reads each share through main's owner
 * cloud transport (`owner.bots.share.read`), so the owner channel is
 * subscribed before the send. Owner only: the read uses the person's
 * credential. A changed state reaches the windows as `updates_changed`.
 */
export function checkSharedBotUpdatesInDaemon(
  params: BotSharedUpdatesCheckParams,
  inProcess: () => Promise<BotSharedUpdatesCheckResult>,
  failClosed: boolean,
): Promise<BotSharedUpdatesCheckResult> {
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.sharedUpdates.check',
    (client) => client.query('core.bots.sharedUpdates.check', params),
    inProcess,
    failClosed,
  );
}

/**
 * Review update of a shared Bot's copy (CAN-9910 B4b). core-daemon asks
 * main to make it (`owner.bots.sharedUpdates.review`) and records what its
 * read found in the one update cache, so the windows offer, and Not now
 * dismisses, the version Review listed. Owner only, as the check.
 */
export function reviewSharedBotUpdateInDaemon(
  params: BotSharedUpdateReviewParams,
  inProcess: () => Promise<BotSharedUpdateReviewResult>,
  failClosed: boolean,
): Promise<BotSharedUpdateReviewResult> {
  return runDaemonRead(
    getReadyOwnerClient,
    'core.bots.sharedUpdates.review',
    (client) => client.query('core.bots.sharedUpdates.review', params),
    inProcess,
    failClosed,
  );
}

// ---------------------------------------------------------------------------
// B2 daemon-routed operations (monitors, proposals, task-result delivery)
// ---------------------------------------------------------------------------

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

async function listBotMonitorsFallback(): Promise<BotMonitorsListResult> {
  if (!isBotsExperimentEnabled()) {
    throw new BotRegistryError('experiment_off');
  }
  const service = getFallbackB2Context().monitorService;
  const bots = (await getBotVisibility().readVisibleBots()).filter(isBotLive);
  const monitors: BotMonitorsListResult['monitors'] = [];
  for (const bot of bots) {
    for (const record of await service.list(bot.botId)) {
      monitors.push({
        botId: record.botId,
        projectId: record.projectId,
        taskId: record.taskId,
        title: record.title,
        startedBy: record.startedBy,
        startedAt: record.startedAt,
      });
    }
  }
  return { monitors };
}

/**
 * Whether this daemon serves `operation` by this build's rules. Another
 * build's daemon has the same operation names, but an older one applies Bot
 * proposals by choices this build ended (CAN-9953).
 */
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

async function runDaemonB2Read<Client extends DaemonBotsClientShape, Result>(
  acquireClient: () => Promise<Client>,
  operation: string,
  invoke: (client: Client) => Promise<Result>,
  inProcess: () => Promise<Result>,
  onUnavailable: () => Result | Promise<Result>,
  onError: (error: unknown) => Result | Promise<Result>,
): Promise<Result> {
  if (!selectDaemonBotsRoute()) {
    return canUseFallbackB2() ? inProcess() : onUnavailable();
  }
  ensureLabsGateSyncSubscribed();
  let client: Client;
  try {
    client = await acquireClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
      return !daemonB2Owned ? inProcess() : onUnavailable();
    }
    return onError(error);
  }
  if (!servesOperation(client, operation)) {
    return !daemonB2Owned ? inProcess() : onUnavailable();
  }
  const botsEnabled = isBotsExperimentEnabled();
  const gateSynced = await syncBotsGateForDaemon(botsEnabled);
  await latchDaemonB2Owned();
  if (!gateSynced) {
    return onUnavailable();
  }
  try {
    return await invoke(client);
  } catch (error) {
    if (lostConnection(client)) {
      if (canUseFallbackB2()) return inProcess();
      return onError(error);
    }
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
      return canUseFallbackB2() ? inProcess() : onUnavailable();
    }
    return onError(error);
  }
}

async function runDaemonB2Write<Client extends DaemonBotsClientShape, Result>(
  acquireClient: () => Promise<Client>,
  operation: string,
  invoke: (client: Client) => Promise<Result>,
  inProcess: () => Promise<Result>,
  onUnavailable: () => Result | Promise<Result>,
  onPreSendError: (error: unknown) => Result | Promise<Result>,
  onPostSendError: (
    error: unknown,
    clientAborted: boolean,
  ) => Result | Promise<Result>,
  onSuccessEvent?: BotEventsItem,
): Promise<Result> {
  if (!selectDaemonBotsRoute()) {
    return canUseFallbackB2() ? inProcess() : onUnavailable();
  }
  ensureLabsGateSyncSubscribed();
  let client: Client;
  try {
    client = await acquireClient();
  } catch (error) {
    if (isPreSendDaemonUnavailable(error)) {
      notePreSendFallback(error);
      return !daemonB2Owned ? inProcess() : onUnavailable();
    }
    return onPreSendError(error);
  }
  if (!servesOperation(client, operation)) {
    return !daemonB2Owned ? inProcess() : onUnavailable();
  }
  const botsEnabled = isBotsExperimentEnabled();
  const gateSynced = await syncBotsGateForDaemon(botsEnabled);
  await latchDaemonB2Owned();
  if (!gateSynced) {
    return onUnavailable();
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

export async function listBotMonitorsInDaemon(
  inProcess: () => Promise<BotMonitorsListResult> = listBotMonitorsFallback,
): Promise<BotMonitorsListResult> {
  if (!isBotsExperimentEnabled()) {
    throw new BotRegistryError('experiment_off');
  }
  const { monitors } = await runDaemonB2Read(
    getPeerClient,
    'core.bots.monitors.list',
    (client) => client.query('core.bots.monitors.list', {}),
    inProcess,
    () => {
      throw daemonB2UnavailableError(
        'Bot monitors are temporarily unavailable.',
      );
    },
    throwOperationError,
  );
  // CAN-10091: every desktop reader of monitor titles lists through here, so
  // a worktree task is named from its current record in this one place.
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

async function stopBotMonitorFallback(
  params: BotMonitorStopParams,
): Promise<BotMonitorStopResult> {
  if (!isBotsExperimentEnabled()) {
    throw new BotRegistryError('experiment_off');
  }
  const ctx = getFallbackB2Context();
  const bot = await getBotVisibility().readVisibleBot(params.botId);
  if (!isBotLive(bot)) throw new BotRegistryError('unknown_bot');
  return ctx.monitorService.stop({
    botId: bot.botId,
    projectId: params.projectId,
    taskId: params.taskId,
  });
}

export async function stopBotMonitorInDaemon(
  params: BotMonitorStopParams,
  inProcess: () => Promise<BotMonitorStopResult> = () =>
    stopBotMonitorFallback(params),
): Promise<BotMonitorStopResult> {
  if (!isBotsExperimentEnabled()) {
    throw new BotRegistryError('experiment_off');
  }
  return runDaemonB2Write(
    getPeerClient,
    'core.bots.monitors.stop',
    (client) =>
      client.instruction('core.bots.monitors.stop', params, {
        signal: client.signal,
      }),
    inProcess,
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
    return await stopBotMonitorInDaemon(params, () =>
      getFallbackB2Context().monitorService.stop(params),
    );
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
  return runDaemonB2Write(
    getReadyOwnerClient,
    'core.bots.monitors.start',
    (client) =>
      client.instruction('core.bots.monitors.start', boundedParams, {
        signal: client.signal,
      }),
    () => getFallbackB2Context().monitorService.start(boundedParams),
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
    } catch {
      // One failing listener must not break sibling window or sync subscribers.
    }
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
    if (client.manifest.has('operations', 'core.bots.monitors.notify')) {
      await latchDaemonB2Owned();
    }
    if (botDeliveriesStartupUnlocked && botOwnerHandlerRegistered) {
      void openOwnerSettlementAndLatchB2().catch(() => undefined);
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
      // Catch-up notice on every open/reopen so commits made before initial
      // connect, during reconnect backoff, or across a daemon restart are not missed.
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
  // Avoid opening the daemon owner session or writing bots-effective.json at
  // startup when Bots is disabled; the Labs snapshot listener connects once enabled.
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

/**
 * The default monitor of a task a Bot created. The task is committed, so this
 * never throws: a refusal is reported in the creation receipt instead.
 */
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

async function notifyBotMonitorsFallback(
  params: BotMonitorNotifyParams,
): Promise<void> {
  const ctx = getFallbackB2Context();
  switch (params.kind) {
    case 'chat_terminal':
      ctx.taskResultDelivery.noteTerminal(params.event);
      if (isBotsExperimentEnabled()) {
        await ctx.monitorService.noteChatTerminal(params.event);
      }
      return;
    case 'scope_ended':
      await ctx.monitorService.noteScopeEnded(
        params.scopeProjectId,
        params.worktreeId,
      );
      return;
    case 'project_ended':
      await ctx.monitorService.noteProjectEnded(params.scopeProjectId);
      return;
    case 'bot_ended':
      await ctx.monitorService.endForBot(params.botId);
      return;
    case 'flush_notices':
      await ctx.proposalNotices.flush();
      return;
  }
}

export async function notifyBotMonitorsInDaemon(
  params: BotMonitorNotifyParams,
): Promise<void> {
  await runDaemonB2Write(
    getReadyOwnerClient,
    'core.bots.monitors.notify',
    async (client) => {
      await client.instruction('core.bots.monitors.notify', params, {
        signal: client.signal,
      });
    },
    () => notifyBotMonitorsFallback(params),
    () => {
      throw daemonB2UnavailableError(
        'Bot monitors are temporarily unavailable.',
      );
    },
    throwOperationError,
    throwPostSendWriteError,
  );
}

/** Watcher intake: forwards canonical terminal event to daemon monitors & task-result delivery. */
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

/** Watcher intake: a task scope was archived or deleted. Never throws. */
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

/** Watcher intake: a whole project was deleted. Never throws. */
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

/** Archive commit: ends all monitors for an archived Bot. */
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
  const inProcess = (): Promise<BotProposalProposeResult> =>
    getFallbackB2Context().proposalService.propose({
      proposer: params.proposer,
      change: params.change,
      ...(params.requestKey !== undefined
        ? { requestKey: params.requestKey }
        : {}),
      ...(options?.assertCurrent !== undefined
        ? { assertCurrent: options.assertCurrent }
        : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
  return runDaemonB2Write(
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
    inProcess,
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

async function getBotProposalViewFallback(
  chatId: string,
  proposalId: string,
  existingCtx?: FallbackB2Context,
): Promise<BotProposalView | null> {
  if (!isBotsExperimentEnabled()) return null;
  const ctx = existingCtx ?? getFallbackB2Context();
  let record: Awaited<ReturnType<BotProposalService['get']>>;
  try {
    record = await ctx.proposalService.get(proposalId);
  } catch {
    return null;
  }
  if (record?.proposer.chatId !== chatId) return null;
  return botProposalsLogic().buildBotProposalView(record, {
    readVisibleBots: () => getBotVisibility().readVisibleBots(),
    projectNames: async (proposer) =>
      new Map(
        (await readProposerAuthorizedProjects(proposer)).map((project) => [
          project.projectId,
          project.displayName,
        ]),
      ),
    wakeCheckRoutine: async (automationId) => {
      const { getAutomationsService } = await import('../automations/service');
      const activity =
        await getAutomationsService().findActivityForBackgroundAuthorization(
          automationId,
        );
      return activity === undefined
        ? null
        : {
            name: activity.name,
            ifCommand: activity.ifCommand?.trim() ? activity.ifCommand : null,
          };
    },
    undoState: (id) => ctx.proposalService.undoState(id),
    offersAlwaysAllow: (id) => ctx.proposalService.offersAlwaysAllow(id),
  });
}

export async function getBotProposalViewInDaemon(
  chatId: string,
  proposalId: string,
): Promise<BotProposalView | null> {
  if (!isBotsExperimentEnabled()) return null;
  return runDaemonB2Read(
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
    () => getBotProposalViewFallback(chatId, proposalId),
    () => null,
    () => null,
  );
}

async function answerBotProposalFallback(
  params: Exclude<BotProposalAnswerParams, { answer: 'set_always_allow' }>,
): Promise<BotProposalAnswerResult> {
  const { chatId, proposalId } = params;
  const ctx = getFallbackB2Context();
  if (!isBotsExperimentEnabled()) {
    return { view: null, error: 'unavailable' };
  }
  const existing = await ctx.proposalService
    .get(proposalId)
    .catch(() => undefined);
  if (existing?.proposer.chatId !== chatId) {
    return { view: null, error: 'unavailable' };
  }
  // CAN-9913: every accept needs the Bot registry, which refuses this
  // computer's callers during a daemon outage; refuse before anything saves.
  const answerError =
    params.answer === 'accept' &&
    (await openDaemonBotsClient(getPeerClient, 'core.bots.get')) === false
      ? 'try_again'
      : await botProposalsLogic().runBotProposalAnswer(
          ctx.proposalService,
          params,
        );
  const flushed = ctx.proposalNotices.flush();
  if (
    params.answer === 'accept' &&
    answerError === null &&
    existing.change.kind === 'create' &&
    existing.change.draft.brief !== undefined
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        flushed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ACCEPT_BRIEF_FLUSH_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    view: await getBotProposalViewFallback(chatId, proposalId, ctx),
    error: answerError,
  };
}

export async function answerBotProposalInDaemon(
  params: Exclude<BotProposalAnswerParams, { answer: 'set_always_allow' }>,
): Promise<BotProposalAnswerResult> {
  if (!isBotsExperimentEnabled()) {
    return { view: null, error: 'unavailable' };
  }
  return runDaemonB2Write(
    getReadyOwnerClient,
    'core.bots.proposals.answer',
    (client) =>
      client.instruction('core.bots.proposals.answer', params, {
        signal: client.signal,
      }),
    () => answerBotProposalFallback(params),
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

// ---------------------------------------------------------------------------
// CAN-10157 (Bot modes S6b): Bot-mode approvals. The daemon serves them; while
// it can't (the B2 rules above), main runs the same store on the same file
// under the same file lock, so the lock is the one writer (D0 R1). Every
// failure is a typed result; nothing here throws to the gate.
// ---------------------------------------------------------------------------

export type BotApprovalRouteFailure = {
  readonly kind: 'unavailable' | 'outcome_unknown';
};
const APPROVALS_UNAVAILABLE: BotApprovalRouteFailure = { kind: 'unavailable' };

interface BotApprovalsFallback {
  readonly store: BotApprovalStore;
  readonly notices: BotApprovalNoticeDelivery;
}
let fallbackApprovals: Promise<BotApprovalsFallback> | null = null;

function getFallbackBotApprovals(): Promise<BotApprovalsFallback> {
  fallbackApprovals ??= Promise.all([
    import('@canopy/core-runtime/node/bots/approval-store'),
    import('@canopy/core-runtime/node/bots/approval-notices'),
  ]).then(
    ([{ createBotApprovalStore }, { createBotApprovalNoticeDelivery }]) => {
      const now = (): Date => new Date();
      const store = createBotApprovalStore({
        filePath: getBotApprovalsFilePath(),
        exceptionsFilePath: getBotModeExceptionsFilePath(),
        now,
        log: logBotsWarn,
      });
      const notices = createBotApprovalNoticeDelivery({
        store,
        now,
        log: logBotsWarn,
        brand: {
          displayName: BRAND.displayName,
          toolNamespace: BRAND.tools.namespace,
        },
        deliver: async (message) => {
          const { deliverGeneratedWatcherMessageToChat } =
            await import('../services/watcher-chat-delivery');
          return deliverGeneratedWatcherMessageToChat(message, {
            canDeliver: isBotsExperimentEnabled,
          });
        },
      });
      return { store, notices };
    },
    (error: unknown) => {
      fallbackApprovals = null;
      throw error;
    },
  );
  return fallbackApprovals;
}

async function flushFallbackBotApprovalNotices(): Promise<void> {
  if (!isBotsExperimentEnabled()) return;
  try {
    await (await getFallbackBotApprovals()).notices.flush();
  } catch (error) {
    logBotsWarn('Owed Bot approval notices could not be flushed.', error);
  }
}

function isOutcomeUnknown(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'outcomeUnknown' in value &&
    value.outcomeUnknown === true
  );
}

async function runBotApprovalFallback<Result>(
  run: (fallback: BotApprovalsFallback) => Promise<Result>,
): Promise<Result | BotApprovalRouteFailure> {
  if (!isBotsExperimentEnabled()) return APPROVALS_UNAVAILABLE;
  try {
    return await run(await getFallbackBotApprovals());
  } catch (error) {
    // `BotApprovalStoreError.outcomeUnknown`: the write may have landed.
    return isOutcomeUnknown(error)
      ? { kind: 'outcome_unknown' }
      : APPROVALS_UNAVAILABLE;
  }
}

function runBotApprovalWrite<Result>(
  operation: string,
  invoke: (client: ElectronDaemonOwnerClient) => Promise<Result>,
  inProcess: (fallback: BotApprovalsFallback) => Promise<Result>,
): Promise<Result | BotApprovalRouteFailure> {
  if (!isBotsExperimentEnabled()) {
    return Promise.resolve(APPROVALS_UNAVAILABLE);
  }
  return runDaemonB2Write<
    ElectronDaemonOwnerClient,
    Result | BotApprovalRouteFailure
  >(
    getReadyOwnerClient,
    operation,
    invoke,
    () => runBotApprovalFallback(inProcess),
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

/** The gate's one write for a held call (D0 §4). */
export function resolveBotApprovalInDaemon(
  request: BotApprovalResolveParams['request'],
  toolUseId: string | null,
): Promise<BotApprovalResolveResult | BotApprovalRouteFailure> {
  // Answer as the store does for what the wire refuses (D0 §4 step 5), so
  // the daemon and the in-process fallback agree.
  if (botApprovalCallBytes(request.call) > BOT_APPROVAL_LIMITS.callBytes)
    return Promise.resolve({ kind: 'cannot_queue', reason: 'too_large' });
  const params: BotApprovalResolveParams = {
    request,
    toolUseId: toolUseId === '' ? null : toolUseId,
  };
  return runBotApprovalWrite(
    'core.bots.approvals.resolve',
    (client) =>
      client.instruction('core.bots.approvals.resolve', params, {
        signal: client.signal,
      }),
    (fallback) => fallback.store.resolve(params.request, params.toolUseId),
  );
}

/** Spends an app-action grant for one tool call (R5). */
export function claimBotApprovalInDaemon(
  params: BotApprovalClaimParams,
): Promise<BotApprovalClaimResult | BotApprovalRouteFailure> {
  return runBotApprovalWrite(
    'core.bots.approvals.claim',
    (client) =>
      client.instruction('core.bots.approvals.claim', params, {
        signal: client.signal,
      }),
    (fallback) => fallback.store.claim(params),
  );
}

/** The person's Approve or Decline (R6); its notice is sent after (R8). */
export function answerBotApprovalInDaemon(
  params: BotApprovalAnswerParams,
): Promise<BotApprovalAnswerResult | BotApprovalRouteFailure> {
  return runBotApprovalWrite(
    'core.bots.approvals.answer',
    (client) =>
      client.instruction('core.bots.approvals.answer', params, {
        signal: client.signal,
      }),
    async (fallback) => {
      const result = await fallback.store.answer(params);
      if (result.kind === 'ok') void fallback.notices.flush();
      return result;
    },
  );
}

/** Current rows, or `null` when approvals can't be read. */
export async function listBotApprovalsInDaemon(
  params: BotApprovalListParams,
): Promise<readonly BotApprovalRow[] | null> {
  if (!isBotsExperimentEnabled()) return null;
  const chat = params.chat;
  return runDaemonB2Read(
    getReadyOwnerClient,
    'core.bots.approvals.list',
    async (client) =>
      (await client.query('core.bots.approvals.list', params)).approvals,
    async () => {
      const rows = await runBotApprovalFallback((fallback) =>
        fallback.store.list(),
      );
      if (!Array.isArray(rows)) return null;
      return chat
        ? rows.filter(
            (row) =>
              row.chat.projectId === chat.projectId &&
              row.chat.worktreeId === chat.worktreeId &&
              row.chat.chatId === chat.chatId,
          )
        : rows;
    },
    () => null,
    () => null,
  );
}

/**
 * The Bot mode exceptions (CAN-10157 S6d), or `null` when they can't be
 * read; the gate then grants nothing by exception.
 */
export async function listBotModeExceptionsInDaemon(): Promise<
  readonly BotModeException[] | null
> {
  if (!isBotsExperimentEnabled()) return null;
  return runDaemonB2Read(
    getReadyOwnerClient,
    'core.bots.approvals.list',
    async (client) =>
      (
        await client.query('core.bots.approvals.list', {
          only: 'exceptions',
        })
      ).exceptions ?? null,
    async () => {
      const exceptions = await runBotApprovalFallback((fallback) =>
        fallback.store.exceptions(),
      );
      return Array.isArray(exceptions) ? exceptions : null;
    },
    () => null,
    () => null,
  );
}

/**
 * CAN-9953: the person's Always allow switch, for Settings. While any change
 * can skip its card, they can see that it is on and turn it off: main reads
 * and writes the switch's file itself, as it does for routine changes, and
 * never waits for a daemon that is gone, another build's or not answering.
 * This is the read a routine change decides by, and every store reads the
 * file again once it changed.
 */
export async function readBotAlwaysAllow(): Promise<boolean> {
  if (!isBotsExperimentEnabled()) {
    throw new BotProposalError('experiment_off');
  }
  return (await getFallbackBotProposalStore().alwaysAllowRevision()) !== null;
}

/** The person's change of it, from Settings or on a routine's card. */
export async function setBotAlwaysAllow(
  enabled: boolean,
  by: BotAlwaysAllowWriter = 'settings',
): Promise<void> {
  if (!isBotsExperimentEnabled()) {
    throw new BotProposalError('experiment_off');
  }
  await botProposalsLogic().writeBotAlwaysAllow(
    getFallbackBotProposalStore(),
    enabled,
    by,
  );
}

// ---------------------------------------------------------------------------
// B3a daemon-routed operations (legacy Orchestrator task migration)
// ---------------------------------------------------------------------------

/**
 * Runs a legacy Orchestrator task migration step (`start`, `resume`, or
 * `delivered`) in `core-daemon` over the proven owner session (CAN-9910 B3a).
 * Fails closed to `{ status: 'pending', step: 'admission' }` if the daemon is
 * unreachable or drops mid-call so the caller retries cleanly from the journal.
 */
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

/**
 * Reads a legacy Orchestrator task's migration journal state from `core-daemon`
 * (CAN-9910 B3a). Returns `{ state: 'unreadable' }` if the daemon cannot be
 * reached so the dialog never starts a duplicate Bot over an unseen journal.
 */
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

/**
 * Lists all readable legacy Orchestrator task migration journals held by
 * `core-daemon` (CAN-9910 B3a).
 */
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

/**
 * Subscribes to Bot registry/settings/monitor changes from `core-daemon`
 * (`core.bots.events`) on selected hosts, plus local store commits (B3
 * archive/delete and fallback).
 *
 * Uses one shared daemon stream fanned out to all local listeners, with a
 * catch-up `registry_changed` notice on every stream open/reopen and immediate
 * local emission after main's own daemon writes.
 */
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

/** Resets cached stores, shared event stream, and owner handler registration (tests only). */
export function resetDaemonBotsRouteForTesting(): void {
  void disposeDaemonBotsRoute();
  for (const entry of archiveStops.values()) clearTimeout(entry.timer);
  archiveStops.clear();
  routeLifetime = new AbortController();
  resetMainBotStoreContextForTesting();
  fallbackProposalStore = null;
  fallbackDisposeInFlight = null;
  fallbackDeliveriesResumed = false;
  fallbackResumeInFlight = false;
  botDeliveriesStartupUnlocked = false;
  daemonB2Owned = false;
  ownerClaimUnsupported = false;
  instructionChangesSingleton = null;
  queuedBotsGate = null;
  botsGateSyncQueue = Promise.resolve(true);
}
