import {
  readAutoArchiveBranches,
  type AutoArchiveBranchPin,
} from './auto-archive-branches';
import { automationRunHoldsActivity } from '@canopy/desktop-shared/lib/automation-run-phase';
import {
  isSavedReferenceOfWorktreeRow,
  savedReferencesOfWorktreeRow,
} from '@canopy/desktop-shared/lib/worktree-saved-references';
import { lstat } from 'node:fs/promises';
import { getWorkspaceWorktreeDir } from './paths';
import { isErrnoException } from './type-guards';
import type { AutoDeleteAttention } from '@canopy/protocol/remote-control/shell/auto-delete-attention';
import { AutoDeleteInspectionError } from './auto-delete-inspection-error';
import { autoArchiveAppError } from './auto-archive-error';
import {
  AppErrorErrnoSchema,
  type AppError,
} from '@canopy/protocol/app-errors';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import { logMainProcessWarn } from './main-process-logging';
import { createChatScopeRoute } from '../canopy-runtime/daemon-chat-scope-route';
import { readDaemonChatActiveSessions } from '../canopy-runtime/daemon-chat-sessions-route';
import type { WorktreeRecoveryDescription } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import {
  describeWorktreeDiscard,
  withTypedArchiveRefusal,
} from './worktree-discard';
import { recoveryFromRefusal } from './worktree-recovery-description';
import { destructiveFailureRecord } from './destructive-failure-context';
import {
  canAdmitInterruptedArchive,
  destructiveArchiveOutcomeSchema,
  findCompletedDestructiveArchive,
  filterBlockingDestructiveRecoveries,
  HELD_REMOVAL_MESSAGE,
  isRemovalHeldByDaemon,
  readDestructiveRecovery,
  readWorkspaceDestructiveRecoveries,
} from './w5-destructive-recovery';
import {
  captureAutoDeleteAttention,
  type AutoDeleteAttentionGeneration,
  listAutoDeleteRecoveryCandidates,
  recordAutoDeleteAttention,
  resolveAutoDeleteAttention,
  resolveAutoDeleteJournalAttention,
  retireReplacedAutoDeleteAttention,
} from './auto-delete-attention';
import { withArchivedWorkspaceOperationLock } from './archived-containers';
import { readChatScopeCommittedAt } from './chat-scope-commit-time';
import { readWorkspaceWorktreesDetailed } from './workspace-persistence';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  type AppAdvisorWatcherSummary,
  type AutoArchiveNotification,
  type AutomationsListResponse,
  type ScheduledActivity,
  type SidebarItem,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { resolveAutoArchiveDays } from '@canopy/desktop-shared/lib/archive-retention';
import {
  listBackgroundWorkTargets,
  subscribeBackgroundWork,
  worktreeBlocksClose,
} from '@canopy/core-runtime/node/agent/session';
import {
  LiveDelegationsError,
  listDelegationActivity,
  parseDelegationSessionKey,
  subscribeDelegationActivity,
  worktreeHasLiveDelegations,
} from '@canopy/core-runtime/node/agent/session';
import {
  getAllActiveSessionInfos,
  subscribeChatSessionActivity,
} from '@canopy/core-runtime/node/agent/session';
import { getAppAdvisorWatcherService } from '../app-advisor/watchers';
import { registerDaemonChatCommitStep } from '../canopy-runtime/daemon-chat-commits';
import {
  chatCommitHold,
  DaemonChatWorkUnavailableError,
  hasDaemonChatWork,
} from '../canopy-runtime/daemon-chat-work';
import {
  isRepeatedFenceRefusal,
  pinChatCommits,
  RemovalFenceUnavailableError,
  runAsUnattendedRemoval,
  runWithChatCommitPin,
} from '../canopy-runtime/unattended-removal';
import {
  projectOwnedChatAutomation,
  withOwnedChatProjectionPass,
  type OwnedChatProjector,
} from '../automations/owned-chat-projection';
import { getAutomationsService } from '../automations/service';
import {
  getActivePipelineExecutionHandles,
  subscribeToActiveCountChange,
} from '../pipelines/pipeline-execution-registry';
import { getWorktreeRuntimeStatuses } from '../services/worktree-runtime-status-service';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  assertNotSplitDestinationWorktreeClaimed,
  assertNotSplitLocked,
  isSplitDestinationWorktreeClaimed,
  isSplitLocked,
} from '../services/split-lock-service';
import type { WorkerTerminalEventType } from '@canopy/core-runtime/node/terminal';
import { workerTerminal } from '../terminal/worker-terminal';
import { readAppAdvisorWorkspaceSettings } from './app-advisor-workspace';
import { listWorkEntryChatSummaries } from './cowork-work-entries';
import { readWorkEntriesFile } from './cowork-work-entries-file';
import { archiveWorkEntry } from './work-entry-archive';
import {
  cleanupLiveWorktreeState,
  purgeLiveWorktreeObservabilityData,
} from './worktree-live-cleanup';
import {
  archiveMultiRepoWorktree,
  archiveSingleRepoWorktree,
  findWorktreeArchiveSourceRefusal,
} from './worktree-service';
import { hasWaitingTransientRetry } from './transient-error-retry-service';
import { scheduleTargets } from '@canopy/core-runtime/node/automation/workflow-schedule-facts';
import { readAllSidebarItems } from './sidebar-items';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { hasWaitingHookChat } from './hook-chat-waiting';
import {
  listActiveHookRunTargets,
  subscribeActiveHookRunsChanged,
} from './hook-runner';
import {
  listTrackedShellScripts,
  subscribeTrackedScriptsChanged,
} from './script-runner';
import {
  touchWorkspaceTarget,
  touchWorkspaceTargetAfterCommit,
} from './workspace-activity';
import {
  WorkspaceTargetAutoArchiveExcludedError,
  withWorkspaceTargetAutoArchiveLease,
  isWorkspaceTargetAutoArchiveTeardown,
} from './workspace-target-exclusion';

const DAY_MS = 24 * 60 * 60 * 1_000;
const AUTO_ARCHIVE_SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1_000;

type AutoArchiveSurface =
  | 'single-repo'
  | 'multi-repo'
  | 'cowork'
  | 'app-advisor';

export interface AutoArchiveCandidate {
  surface: AutoArchiveSurface;
  workspaceId: string;
  workspaceName: string;
  targetId: string;
  targetName: string;
  createdAt: string;
  lastTouchedAt?: string;
  inactivityDays: number;
  deleteBranch?: boolean;
  worktree?: WorktreeData;
  recoveryOnly?: true;
}

export interface AutoArchiveResult {
  candidate: AutoArchiveCandidate;
  status: 'success' | 'failure' | 'attention';
  recovery?: WorktreeRecoveryDescription;
  error?: string;
  appError?: AppError;
  warnings?: string[];
}

interface CurrentAutoArchivePolicy {
  deleteBranch?: boolean;
}

let autoArchiveResultListener:
  | ((notification: AutoArchiveNotification) => void)
  | null = null;

export function setAutoArchiveResultListener(
  listener: ((notification: AutoArchiveNotification) => void) | null,
): void {
  autoArchiveResultListener = listener;
}

export interface AutoArchiveDependencies {
  listSidebarItems: () => Promise<SidebarItem[]>;
  reconcileAttention?: (workspaceIds: readonly string[]) => Promise<void>;
  readAttention?: (
    workspaceIds: readonly string[],
  ) => Promise<AutoDeleteAttention[]>;
  readWorkEntries: (
    workspaceId: string,
  ) => ReturnType<typeof readWorkEntriesFile>;
  listWorkEntryChatSummaries: (
    workspaceId: string,
  ) => ReturnType<typeof listWorkEntryChatSummaries>;
  readAppAdvisorSettings: () => ReturnType<
    typeof readAppAdvisorWorkspaceSettings
  >;
  readCustomBotRetention?: (botId: BotId) => Promise<{
    archiveRetentionDays: number | null;
    autoArchiveDays: number | null;
  } | null>;
  listWatchers: () => Promise<AppAdvisorWatcherSummary[]>;
  listAutomations: () => Promise<
    AutomationsListResponse & {
      unavailable?: ScheduledActivity[];
      interrupted?: boolean;
    }
  >;
  archive: (
    candidate: AutoArchiveCandidate,
  ) => Promise<void | WorkspaceTargetRemovalOutcome>;
  isRuntimeBusy: (candidate: AutoArchiveCandidate) => Promise<boolean>;
  readChatActivityAt?: (
    candidate: AutoArchiveCandidate,
  ) => Promise<number | null>;
  touch: (workspaceId: string, targetId: string, now: number) => Promise<void>;
  onResult: (result: AutoArchiveResult) => void;
}

async function workspaceRetention(
  item: {
    id: string;
    archiveRetentionDays?: number | null;
    autoArchiveDays?: number | null;
  },
  deps: Pick<AutoArchiveDependencies, 'readCustomBotRetention'>,
): Promise<{
  archiveRetentionDays: number | null | undefined;
  autoArchiveDays: number | null | undefined;
}> {
  const botId = botIdForProjectId(item.id);
  if (
    botId === null ||
    botId === APP_ADVISOR_BOT_ID ||
    deps.readCustomBotRetention === undefined
  )
    return {
      archiveRetentionDays: item.archiveRetentionDays,
      autoArchiveDays: item.autoArchiveDays,
    };
  const retention = await deps.readCustomBotRetention(botId);
  return retention ?? { archiveRetentionDays: null, autoArchiveDays: null };
}

function targetKey(workspaceId: string, targetId: string): string {
  return `${workspaceId}\0${targetId}`;
}

function appAdvisorReadFailureCategory(error: unknown): string {
  try {
    const failure = readIpcOperationFailure(error);
    if (failure !== undefined) return failure.status;
    if (isErrnoException(error)) {
      const errno = AppErrorErrnoSchema.safeParse(error.code);
      if (errno.success) return errno.data;
    }
  } catch {}
  return 'unknown';
}

function isValidTimestamp(value: string | undefined): boolean {
  return value !== undefined && Number.isFinite(Date.parse(value));
}

function workEntryDisplayName(entry: {
  id: string;
  title?: string;
  summary?: { title: string };
}): string {
  return entry.title?.trim() || entry.summary?.title || entry.id;
}

export async function collectAutoArchiveCandidates(
  deps: Pick<
    AutoArchiveDependencies,
    | 'listSidebarItems'
    | 'readWorkEntries'
    | 'readAppAdvisorSettings'
    | 'readAttention'
    | 'readCustomBotRetention'
  >,
): Promise<AutoArchiveCandidate[]> {
  const candidates: AutoArchiveCandidate[] = [];
  const items = await deps.listSidebarItems();
  for (const item of items) {
    if (item.type === 'cowork') {
      const retention = await workspaceRetention(item, deps);
      const inactivityDays = resolveAutoArchiveDays(
        'cowork',
        retention.archiveRetentionDays,
        retention.autoArchiveDays,
      );
      if (inactivityDays === null) continue;
      const entries = await deps.readWorkEntries(item.id);
      for (const entry of entries.entries) {
        if (
          entry.id === BOT_PRIMARY_SCOPE_ID &&
          botIdForProjectId(item.id)?.startsWith('bot_')
        )
          continue;
        candidates.push({
          surface: 'cowork',
          workspaceId: item.id,
          workspaceName: item.name,
          targetId: entry.id,
          targetName: workEntryDisplayName(entry),
          createdAt: entry.createdAt,
          ...(entry.lastTouchedAt
            ? { lastTouchedAt: entry.lastTouchedAt }
            : {}),
          inactivityDays,
        });
      }
      continue;
    }

    const inactivityDays = resolveAutoArchiveDays(
      item.type,
      item.archiveRetentionDays,
      item.autoArchiveDays,
    );
    if (inactivityDays === null) continue;
    for (const worktree of item.worktrees) {
      if (
        worktree.uuid === BOT_PRIMARY_SCOPE_ID &&
        botIdForProjectId(item.id)?.startsWith('bot_')
      )
        continue;
      candidates.push({
        surface: item.type,
        workspaceId: item.id,
        workspaceName: item.name,
        targetId: worktree.uuid,
        targetName: worktree.label?.trim() || worktree.branchName,
        createdAt: worktree.createdAt,
        ...(worktree.lastTouchedAt
          ? { lastTouchedAt: worktree.lastTouchedAt }
          : {}),
        inactivityDays,
        deleteBranch: item.autoArchiveDeleteBranch === true,
        worktree,
      });
    }
  }

  try {
    const appAdvisorSettings = await deps.readAppAdvisorSettings();
    const appAdvisorDays = resolveAutoArchiveDays(
      'app-advisor',
      appAdvisorSettings.archiveRetentionDays,
      appAdvisorSettings.autoArchiveDays,
    );
    if (appAdvisorDays !== null) {
      const entries = await deps.readWorkEntries(APP_ADVISOR_PROJECT_ID);
      const { orchestratorCustomName } =
        await import('../project-discovery/bots/registry');
      const workspaceName = orchestratorCustomName() ?? ORCHESTRATOR_LABEL;
      for (const entry of entries.entries) {
        if (entry.id === APP_ADVISOR_WORKTREE_ID) continue;
        candidates.push({
          surface: 'app-advisor',
          workspaceId: APP_ADVISOR_PROJECT_ID,
          workspaceName,
          targetId: entry.id,
          targetName: workEntryDisplayName(entry),
          createdAt: entry.createdAt,
          ...(entry.lastTouchedAt
            ? { lastTouchedAt: entry.lastTouchedAt }
            : {}),
          inactivityDays: appAdvisorDays,
        });
      }
    }
  } catch (error) {
    logMainProcessWarn(
      `Skipped ${ORCHESTRATOR_LABEL} Auto Delete this sweep: its settings could not be read`,
      { reason: appAdvisorReadFailureCategory(error) },
    );
  }
  for (const attention of (await deps.readAttention?.(
    items.map((item) => item.id),
  )) ?? []) {
    if (attention.kind !== 'worktree' || attention.reason.intent !== 'delete')
      continue;
    const item = items.find((item) => item.id === attention.workspaceId);
    if (
      !item ||
      item.type === 'cowork' ||
      item.worktrees.some((row) =>
        isSavedReferenceOfWorktreeRow(row, attention.worktreeId),
      )
    )
      continue;
    const inactivityDays = resolveAutoArchiveDays(
      item.type,
      item.archiveRetentionDays,
      item.autoArchiveDays,
    );
    if (inactivityDays === null) continue;
    candidates.push({
      surface: item.type,
      workspaceId: item.id,
      workspaceName: item.name,
      targetId: attention.worktreeId,
      targetName: attention.worktreeName,
      createdAt: attention.createdAt,
      inactivityDays,
      recoveryOnly: true,
    });
  }
  return candidates;
}

export async function resolveCurrentAutoArchivePolicy(
  candidate: AutoArchiveCandidate,
  evaluatedAt: number,
  deps: Pick<
    AutoArchiveDependencies,
    'listSidebarItems' | 'readAppAdvisorSettings' | 'readCustomBotRetention'
  >,
): Promise<CurrentAutoArchivePolicy> {
  let inactivityDays: number | null = null;
  let deleteBranch: boolean | undefined;
  if (candidate.surface === 'app-advisor') {
    const settings = await deps.readAppAdvisorSettings();
    inactivityDays = resolveAutoArchiveDays(
      'app-advisor',
      settings.archiveRetentionDays,
      settings.autoArchiveDays,
    );
  } else {
    const item = (await deps.listSidebarItems()).find(
      (entry) =>
        entry.id === candidate.workspaceId && entry.type === candidate.surface,
    );
    if (item) {
      const retention =
        item.type === 'cowork' ? await workspaceRetention(item, deps) : item;
      inactivityDays = resolveAutoArchiveDays(
        item.type,
        retention.archiveRetentionDays,
        retention.autoArchiveDays,
      );
      if (item.type === 'single-repo' || item.type === 'multi-repo') {
        deleteBranch = item.autoArchiveDeleteBranch === true;
      }
    }
  }
  const activityAt = candidate.lastTouchedAt ?? candidate.createdAt;
  if (
    inactivityDays === null ||
    !isValidTimestamp(activityAt) ||
    Date.parse(activityAt) > evaluatedAt - inactivityDays * DAY_MS
  ) {
    throw new WorkspaceTargetAutoArchiveExcludedError(
      'Auto Delete policy changed before deletion',
    );
  }
  return deleteBranch === undefined ? {} : { deleteBranch };
}

export const ANY_PROJECT = '';

function scheduleNamesCandidate(
  keys: ReadonlySet<string>,
  { workspaceId, targetId, worktree }: AutoArchiveCandidate,
): boolean {
  const names = worktree ? savedReferencesOfWorktreeRow(worktree) : [targetId];
  return names.some(
    (name) =>
      keys.has(targetKey(workspaceId, name)) ||
      keys.has(targetKey(ANY_PROJECT, name)),
  );
}

export function collectScheduledAutomationTargetKeys(
  activities: ScheduledActivity[],
  runningActivityIds: ReadonlySet<string>,
  project: OwnedChatProjector = projectOwnedChatAutomation,
): Set<string> {
  return withOwnedChatProjectionPass(() =>
    scheduledAutomationTargetKeys(activities, runningActivityIds, project),
  );
}

function scheduledAutomationTargetKeys(
  activities: ScheduledActivity[],
  runningActivityIds: ReadonlySet<string>,
  project: OwnedChatProjector,
): Set<string> {
  const keys = new Set<string>();
  for (const activity of activities) {
    if (!activity.enabled && !runningActivityIds.has(activity.id)) continue;
    const projected = project(activity, activities);
    const { targets } = scheduleTargets(
      projected.ownedPipeline?.storedAction ?? projected.action,
      resolveCoworkWorkspaceId,
    );
    for (const { projectId = ANY_PROJECT, worktreeId } of targets)
      keys.add(targetKey(projectId, worktreeId));
  }
  return keys;
}

export const CHAT_WATCHER_HOLD_MS = 10 * 60_000;

function liveSessions(): ReturnType<typeof getAllActiveSessionInfos> {
  return getAllActiveSessionInfos().filter(
    (session) =>
      session.turnActive ||
      session.pendingMessageCount > 0 ||
      (session.activeBackgroundTaskCount ?? 0) > 0,
  );
}

export function collectWatcherTargetKeys(
  watchers: AppAdvisorWatcherSummary[],
  chatOwners: ReadonlyMap<string, string>,
  chats?: { live: ReadonlySet<string>; now: number },
): Set<string> {
  const keys = new Set<string>();
  for (const watcher of watchers) {
    if (watcher.status !== 'active' && watcher.status !== 'firing') continue;
    const destinationOwner = chatOwners.get(
      `${watcher.destination.projectId}\0${watcher.destination.chatId}`,
    );
    keys.add(
      targetKey(
        watcher.destination.projectId,
        destinationOwner ?? watcher.destination.worktreeId,
      ),
    );
    const target = watcher.target;
    if (
      chats &&
      target.kind === 'worktree_chat' &&
      watcher.status === 'active' &&
      !chats.live.has(`${target.projectId}\0${target.chatId}`) &&
      chats.now - Date.parse(watcher.updatedAt ?? watcher.createdAt) >=
        CHAT_WATCHER_HOLD_MS
    )
      continue;
    if (
      target.kind === 'worktree_chat' ||
      target.kind === 'worktree_chat_scope' ||
      target.kind === 'worktree_pipeline' ||
      target.kind === 'worktree_hook'
    ) {
      keys.add(targetKey(target.projectId, target.worktreeId));
    } else if (target.kind === 'standalone_chat') {
      const owner = chatOwners.get(`${target.projectId}\0${target.chatId}`);
      if (owner) keys.add(targetKey(target.projectId, owner));
    }
  }
  return keys;
}

export const DAEMON_SESSIONS_BUSY_DEADLINE_MS = 5_000;

function mainKeepsChats(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): boolean {
  try {
    return !createChatScopeRoute().isDaemon(scope);
  } catch {
    return false;
  }
}

export async function daemonSessionsBusy(
  candidate: Pick<AutoArchiveCandidate, 'workspaceId' | 'targetId'>,
  deadlineMs: number = DAEMON_SESSIONS_BUSY_DEADLINE_MS,
): Promise<boolean> {
  const scope = {
    projectId: candidate.workspaceId,
    worktreeId: candidate.targetId,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('The background service answered too late.')),
      deadlineMs,
    );
    timer.unref?.();
  });
  try {
    const daemon = await Promise.race([
      readDaemonChatActiveSessions(scope),
      late,
    ]);
    return (
      daemon !== null &&
      (daemon.activeChatIds.length > 0 ||
        (daemon.sessions ?? []).some(
          (session) =>
            session.turnActive || (session.activeBackgroundTaskCount ?? 0) > 0,
        ))
    );
  } catch (error) {
    const unavailable = new DaemonChatWorkUnavailableError(error);
    if (unavailable.lasting && mainKeepsChats(scope)) return false;
    throw unavailable;
  } finally {
    clearTimeout(timer);
  }
}

function readChatActivityAt(
  candidate: AutoArchiveCandidate,
): Promise<number | null> {
  if (candidate.recoveryOnly) return Promise.resolve(null);
  return readChatScopeCommittedAt({
    projectId: candidate.workspaceId,
    worktreeId: candidate.targetId,
  });
}

function inactiveUntil(candidate: AutoArchiveCandidate, now: number): number {
  return now - candidate.inactivityDays * DAY_MS;
}

async function runtimeBusyReasons(
  candidate: AutoArchiveCandidate,
): Promise<WorkspaceTargetBusyReason[]> {
  if (worktreeHasLiveDelegations(candidate.workspaceId, candidate.targetId))
    return ['agent'];
  if (worktreeBlocksClose(candidate.workspaceId, candidate.targetId))
    return ['background work'];
  const activeSessions = liveSessions().filter(
    (session) =>
      session.projectId === candidate.workspaceId &&
      session.worktreeId === candidate.targetId,
  );
  if (activeSessions.length) return activeSessions.map(() => 'agent');
  if (hasWaitingTransientRetry(candidate.workspaceId, candidate.targetId))
    return ['agent'];
  const worktree =
    candidate.worktree ??
    ({
      uuid: candidate.targetId,
      displayName: candidate.targetName,
      branchName: candidate.targetName,
      createdAt: candidate.createdAt,
    } satisfies WorktreeData);
  const statuses = await getWorktreeRuntimeStatuses(
    [{ workspaceId: candidate.workspaceId, worktree }],
    undefined,
    { includeSettledPausedPipelines: false },
  );
  const status = statuses.get(
    targetKey(candidate.workspaceId, candidate.targetId),
  );
  const reasons: WorkspaceTargetBusyReason[] = [];
  if (status?.isStreaming && isChatStateConstructionAdmitted())
    reasons.push('agent');
  if (status?.pipelineStatus) reasons.push('workflow');
  if (status?.terminalStatus) reasons.push('terminal');
  if (status?.scriptStatus) reasons.push('script');
  if (status?.hookStatus) reasons.push('hook');
  if (status?.isRunningRun) reasons.push('background work');
  if (reasons.length === 0 && !candidate.recoveryOnly) {
    const scope = {
      projectId: candidate.workspaceId,
      worktreeId: candidate.targetId,
    };
    if (
      (await hasDaemonChatWork(scope)) ||
      (await daemonSessionsBusy(candidate))
    )
      reasons.push('agent');
    else if (await hasWaitingHookChat(scope)) reasons.push('hook');
  }
  return reasons;
}

export async function isAutoArchiveRuntimeBusy(
  candidate: AutoArchiveCandidate,
): Promise<boolean> {
  return (await runtimeBusyReasons(candidate)).length > 0;
}

export interface WorkspaceTargetRemovalPolicy {
  mode: 'delete' | 'archive';
  teardown: 'error' | 'force';
  branch:
    | { kind: 'preference' }
    | { kind: 'keep' }
    | { kind: 'confirmed'; forceBranches: readonly AutoArchiveBranchPin[] };
  confirmedBranches?: readonly AutoArchiveBranchPin[];
}

export type WorkspaceTargetRemovalOutcome =
  | { status: 'success'; warnings?: string[] }
  | { status: 'obsolete' }
  | {
      status: 'attention';
      recovery: WorktreeRecoveryDescription;
      fresh: boolean;
    };

interface AutoDeleteTransition {
  obsolete: boolean;
  recoveringQuarantine: boolean;
  recovery: WorktreeRecoveryDescription | null;
  generations: readonly AutoDeleteAttentionGeneration[];
  completedBefore?: readonly string[];
}

interface AutoDeleteTeardownFailure {
  error: unknown;
  completedBefore?: readonly string[];
}

async function captureAttention(
  workspaceId: string,
): Promise<AutoDeleteAttentionGeneration[]> {
  return captureAutoDeleteAttention(workspaceId).catch((error: unknown) => {
    logMainProcessWarn('Could not read Auto Delete attention', error);
    return [];
  });
}

async function checkoutPresence(
  candidate: AutoArchiveCandidate,
): Promise<'live' | 'absent' | 'unknown'> {
  try {
    const stat = await lstat(
      getWorkspaceWorktreeDir(candidate.workspaceId, candidate.targetId),
    );
    return stat.isDirectory() && !stat.isSymbolicLink() ? 'live' : 'unknown';
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return 'absent';
    throw error;
  }
}

async function inspectAutoDeleteTransition(
  candidate: AutoArchiveCandidate,
  intent: 'archive' | 'delete',
  teardownFailure?: AutoDeleteTeardownFailure,
): Promise<AutoDeleteTransition> {
  const request = {
    workspaceId: candidate.workspaceId,
    worktreeId: candidate.targetId,
    intent,
    expectedCreatedAt: candidate.createdAt,
  };
  const generations = await captureAttention(candidate.workspaceId);
  let completedBefore: string[] | undefined;
  const result = (
    recovery: WorktreeRecoveryDescription | null,
    obsolete = false,
    recoveringQuarantine = false,
  ): AutoDeleteTransition => ({
    recovery,
    recoveringQuarantine,
    obsolete,
    generations,
    completedBefore,
  });
  try {
    const inventory = await readWorkspaceWorktreesDetailed(
      candidate.workspaceId,
      {
        persistRemovalCleanup: false,
        includeRecentlyRemoved: true,
      },
    );
    if (inventory.authority !== 'ok')
      throw (
        inventory.unserved ?? new Error('Worktree identity could not be read.')
      );
    const current = inventory.worktrees.find((row) =>
      isSavedReferenceOfWorktreeRow(row, candidate.targetId),
    );
    if (current) {
      if (
        generations.some(
          ({ attention }) =>
            attention.kind === 'worktree' &&
            attention.worktreeId === candidate.targetId &&
            attention.createdAt !== current.createdAt,
        )
      )
        await retireReplacedAutoDeleteAttention([
          {
            workspaceId: candidate.workspaceId,
            worktreeId: candidate.targetId,
            createdAt: current.createdAt,
          },
        ]).catch((error: unknown) =>
          logMainProcessWarn('Could not retire Auto Delete attention', error),
        );
      if (current.createdAt !== candidate.createdAt) return result(null, true);
    }
    const records = await readWorkspaceDestructiveRecoveries(
      candidate.workspaceId,
    );
    if (
      records.some(
        (record) =>
          (record.worktreeId === candidate.targetId ||
            (current !== undefined &&
              record.worktreeId !== undefined &&
              isSavedReferenceOfWorktreeRow(current, record.worktreeId))) &&
          isRemovalHeldByDaemon(record),
      )
    )
      throw new WorkspaceTargetAutoArchiveExcludedError(HELD_REMOVAL_MESSAGE);
    completedBefore = records
      .filter((record) => {
        const outcome = destructiveArchiveOutcomeSchema.safeParse(
          record.outcome,
        );
        return (
          record.worktreeId === candidate.targetId &&
          record.createdAt === candidate.createdAt &&
          record.state === 'completed' &&
          !record.cleanupRequired &&
          record.steps.every((step) => step.state === 'done') &&
          outcome.success &&
          outcome.data.success
        );
      })
      .map((record) => record.operationId);
    await resolveAutoDeleteJournalAttention(
      candidate.workspaceId,
      generations,
    ).catch((error: unknown) =>
      logMainProcessWarn(
        'Could not resolve Auto Delete journal attention',
        error,
      ),
    );
    const blocking = await filterBlockingDestructiveRecoveries(
      records,
      candidate.targetId,
      true,
    );
    let standing = generations.filter(
      ({ attention }) =>
        attention.kind === 'worktree' &&
        attention.worktreeId === candidate.targetId &&
        attention.createdAt === candidate.createdAt,
    );
    if (
      !current &&
      blocking.length === 0 &&
      (await checkoutPresence(candidate)) === 'absent'
    ) {
      const completed = await findCompletedDestructiveArchive(
        candidate.workspaceId,
        candidate.targetId,
        candidate.createdAt,
      );
      const outcome = destructiveArchiveOutcomeSchema.safeParse(
        completed?.outcome,
      );
      const failedOperation = destructiveFailureRecord(
        teardownFailure?.error,
      )?.operationId;
      if (
        completed &&
        (!failedOperation ||
          failedOperation === completed.operationId ||
          (teardownFailure?.completedBefore !== undefined &&
            !teardownFailure.completedBefore.includes(
              completed.operationId,
            ))) &&
        !completed.cleanupRequired &&
        outcome.success &&
        outcome.data.success &&
        (completed.operation === 'worktree-archive' ||
          completed.operation === 'worktree-delete') &&
        completed.steps.every((step) => step.state === 'done') &&
        standing.every(
          (row) => !row.completedBefore?.includes(completed.operationId),
        )
      ) {
        await resolveAutoDeleteAttention(
          candidate.workspaceId,
          candidate.targetId,
          candidate.createdAt,
          false,
          generations,
        ).catch((error: unknown) =>
          logMainProcessWarn('Could not resolve Auto Delete attention', error),
        );
        return result(null, true);
      }
    }
    if (
      blocking.length === 1 &&
      !candidate.recoveryOnly &&
      (candidate.surface === 'single-repo' ||
        candidate.surface === 'multi-repo')
    ) {
      const journal = await readDestructiveRecovery(
        candidate.workspaceId,
        candidate.targetId,
      );
      if (
        journal !== null &&
        journal.operationId === blocking[0].operationId &&
        (await canAdmitInterruptedArchive(journal, {
          operation: 'worktree-archive',
          worktreeId: candidate.targetId,
          createdAt: candidate.createdAt,
        })) &&
        (await findWorktreeArchiveSourceRefusal(
          candidate.workspaceId,
          [candidate.targetId],
          candidate.surface,
        )) === undefined
      )
        return result(
          null,
          false,
          journal.steps.some(
            (step) =>
              step.phase === 'checkout-quarantine' && step.state === 'done',
          ),
        );
    }
    if (blocking.length === 0 && teardownFailure)
      return result(recoveryFromRefusal(request, teardownFailure.error));
    if (current && blocking.length === 0) {
      const unsupported = standing.filter(
        (row) =>
          row.operationIds.length === 0 &&
          row.attention.reason.code === 'external.worktree_recovery_required' &&
          row.attention.reason.stoppingPoint.phase === 'unknown' &&
          row.attention.reason.stoppingPoint.state === 'unknown',
      );
      if (
        unsupported.length > 0 &&
        (await checkoutPresence(candidate)) === 'live'
      ) {
        await resolveAutoDeleteAttention(
          candidate.workspaceId,
          candidate.targetId,
          candidate.createdAt,
          false,
          unsupported,
        ).catch((error: unknown) =>
          logMainProcessWarn('Could not resolve Auto Delete attention', error),
        );
        standing = standing.filter((row) => !unsupported.includes(row));
      }
    }
    if (blocking.length === 0 && standing.length === 0) {
      return result(null, candidate.recoveryOnly === true);
    }
    const description = await describeWorktreeDiscard(
      candidate.workspaceId,
      candidate.targetId,
      { recovery: request },
    );
    const recovery = description.recovery ?? recoveryFromRefusal(request);
    const withdrawn =
      blocking.length === 0 ? standing[0]?.attention : undefined;
    return result(
      withdrawn
        ? {
            ...recovery,
            ...withdrawn.reason,
            evidence: { kind: 'unknown' },
          }
        : recovery,
    );
  } catch (error) {
    if (error instanceof WorkspaceTargetAutoArchiveExcludedError) throw error;
    if (
      (error instanceof W5CommitRefusedError &&
        error.reason === 'recovery-required') ||
      destructiveFailureRecord(error)
    )
      return result(recoveryFromRefusal(request, error));
    throw new AutoDeleteInspectionError(error);
  }
}

export async function inspectAutoDeleteRecovery(
  candidate: AutoArchiveCandidate,
  intent: 'archive' | 'delete',
): Promise<AutoDeleteTransition> {
  return withArchivedWorkspaceOperationLock(candidate.workspaceId, () =>
    inspectAutoDeleteTransition(candidate, intent),
  );
}

export async function recordCurrentAutoDeleteAttention(
  candidate: AutoArchiveCandidate,
  intent: 'archive' | 'delete',
  teardownFailure?: AutoDeleteTeardownFailure,
): Promise<WorkspaceTargetRemovalOutcome> {
  return withArchivedWorkspaceOperationLock(candidate.workspaceId, async () => {
    const transition = await inspectAutoDeleteTransition(
      candidate,
      intent,
      teardownFailure,
    );
    if (transition.obsolete || !transition.recovery)
      return { status: 'obsolete' };
    const recovery = transition.recovery;
    const fresh = await recordAutoDeleteAttention(
      {
        workspaceId: candidate.workspaceId,
        worktreeId: candidate.targetId,
        createdAt: candidate.createdAt,
        worktreeName: candidate.targetName,
      },
      recovery,
      transition.completedBefore,
    ).catch((error: unknown) => {
      logMainProcessWarn('Could not persist Auto Delete attention', error);
      return false;
    });
    return { status: 'attention', recovery, fresh };
  });
}

async function reconcileAutoDeleteIncidents(
  workspaceIds: readonly string[],
): Promise<void> {
  for (const workspaceId of workspaceIds) {
    const generations = await captureAttention(workspaceId);
    for (const { attention } of generations) {
      if (attention.kind !== 'worktree') continue;
      await withArchivedWorkspaceOperationLock(workspaceId, () =>
        inspectAutoDeleteTransition(
          {
            surface: 'single-repo',
            workspaceId,
            workspaceName: '',
            targetId: attention.worktreeId,
            targetName: attention.worktreeName,
            createdAt: attention.createdAt,
            inactivityDays: 0,
            recoveryOnly: true,
          },
          attention.reason.intent,
        ),
      ).catch((error: unknown) =>
        logMainProcessWarn('Could not reconcile Auto Delete attention', error),
      );
    }
    if (
      generations.some(({ attention }) => attention.kind === 'journal-review')
    ) {
      await withArchivedWorkspaceOperationLock(workspaceId, async () => {
        try {
          await readWorkspaceDestructiveRecoveries(workspaceId);
          await resolveAutoDeleteJournalAttention(workspaceId, generations);
        } catch (error) {
          logMainProcessWarn(
            'Could not reconcile Auto Delete journal attention',
            error,
          );
        }
      });
    }
  }
}

export async function removeWorkspaceTarget(
  candidate: AutoArchiveCandidate,
  policy: WorkspaceTargetRemovalPolicy,
  archiveTrigger: 'auto-delete' | 'agent',
  revalidateAutoArchivePolicy?: () => Promise<CurrentAutoArchivePolicy>,
): Promise<WorkspaceTargetRemovalOutcome> {
  const chatCommits = await pinChatCommits({
    projectId: candidate.workspaceId,
    worktreeId: candidate.targetId,
    recoveryOnly: candidate.recoveryOnly,
  });
  const touchedPin = revalidateAutoArchivePolicy
    ? { expectedLastTouchedAt: candidate.lastTouchedAt }
    : {};
  const unattended = <T>(removal: () => Promise<T>): Promise<T> =>
    runWithChatCommitPin(chatCommits, () => runAsUnattendedRemoval(removal));
  if (candidate.surface === 'cowork' || candidate.surface === 'app-advisor') {
    const result = await unattended(() =>
      archiveWorkEntry({
        workspaceId: candidate.workspaceId,
        entryId: candidate.targetId,
        requireArchivedContainer: true,
        expectedCreatedAt: candidate.createdAt,
        lockAfterArchive: policy.mode === 'archive',
        ...touchedPin,
        revalidateAutoArchivePolicy,
      }),
    );
    return { status: 'success', warnings: result.warnings };
  }
  assertNotSplitLocked(
    candidate.workspaceId,
    candidate.targetId,
    'automatically deleting the worktree',
  );
  assertNotSplitDestinationWorktreeClaimed(
    candidate.workspaceId,
    candidate.targetId,
    'automatically deleting the worktree',
  );
  const archive =
    candidate.surface === 'single-repo'
      ? archiveSingleRepoWorktree
      : archiveMultiRepoWorktree;
  const recoveryRequest = {
    workspaceId: candidate.workspaceId,
    worktreeId: candidate.targetId,
    intent: policy.mode,
    expectedCreatedAt: candidate.createdAt,
  };
  const transition = await withArchivedWorkspaceOperationLock(
    candidate.workspaceId,
    () => inspectAutoDeleteTransition(candidate, policy.mode),
  );
  if (transition.obsolete) return { status: 'obsolete' };
  const prior = transition.recovery;
  if (
    (candidate.recoveryOnly && !prior?.actions.finishArchive.eligible) ||
    (prior &&
      !prior.actions.retry.eligible &&
      !prior.actions.finishArchive.eligible)
  )
    return recordCurrentAutoDeleteAttention(candidate, policy.mode);
  const recoveringQuarantine = transition.recoveringQuarantine;
  const expectedAutoArchiveBranches =
    recoveringQuarantine || prior?.actions.finishArchive.eligible
      ? undefined
      : (policy.confirmedBranches ??
        (await readAutoArchiveBranches(
          candidate.workspaceId,
          candidate.targetId,
          candidate.surface,
          candidate.worktree,
        )));
  const warnings: string[] = [];
  let result: Awaited<ReturnType<typeof archive>>;
  try {
    result = await withTypedArchiveRefusal(
      { ...recoveryRequest, typedRefusal: true, archiveTrigger },
      () =>
        unattended(() =>
          archive({
            archiveTrigger,
            sourceAdmission: 'required',
            workspaceId: candidate.workspaceId,
            worktreeId: candidate.targetId,
            expectedCreatedAt: candidate.createdAt,
            ...touchedPin,
            expectedAutoArchiveBranches,
            resumeRecordedBranchDeletion: recoveringQuarantine,
            forceConfirmedBranches:
              policy.branch.kind === 'confirmed'
                ? policy.branch.forceBranches
                : undefined,
            deleteBranch:
              policy.branch.kind === 'keep' ? false : candidate.deleteBranch,
            revalidateAutoArchivePolicy,
            runAutoArchiveTeardown: async (executionId) => {
              const { electronTeardownPort } =
                await import('./auto-archive-teardown');
              const teardown = await electronTeardownPort.runTeardown({
                workspaceId: candidate.workspaceId,
                worktreeId: candidate.targetId,
                multiRepo: candidate.surface === 'multi-repo',
                operation: 'Auto Delete',
                tolerateFailure: policy.teardown === 'force',
                executionId,
              });
              warnings.push(...teardown.warnings);
            },
            requireArchivedContainer: true,
            lockAfterArchive: policy.mode === 'archive',
            observabilityMode: 'live-service',
            liveServices: {
              cleanupLiveState: cleanupLiveWorktreeState,
              purgeObservabilityData: purgeLiveWorktreeObservabilityData,
            },
          }),
        ),
    );
  } catch (error) {
    const record = destructiveFailureRecord(error);
    if (
      record?.workspaceId !== candidate.workspaceId ||
      record.worktreeId !== candidate.targetId ||
      record.createdAt !== candidate.createdAt ||
      (record.operation !== 'worktree-archive' &&
        record.operation !== 'worktree-delete') ||
      !record.steps.some(
        (step) => step.phase === 'teardown-script' && step.state !== 'done',
      )
    )
      throw error;
    const { AutoArchiveTeardownFailedError } =
      await import('./auto-archive-teardown');
    if (!(error instanceof AutoArchiveTeardownFailedError)) throw error;
    return recordCurrentAutoDeleteAttention(candidate, policy.mode, {
      error,
      completedBefore: transition.completedBefore,
    });
  }
  if (result.refusal) {
    if (result.refusal.recovery)
      return recordCurrentAutoDeleteAttention(candidate, policy.mode);
    throw new Error(result.refusal.message);
  }
  if (!result.success) throw new Error('Worktree removal did not complete.');
  await resolveAutoDeleteAttention(
    candidate.workspaceId,
    candidate.targetId,
    candidate.createdAt,
    false,
    transition.generations,
  ).catch((error: unknown) =>
    logMainProcessWarn('Could not resolve Auto Delete attention', error),
  );
  return {
    status: 'success',
    warnings: [...warnings, ...(result.warnings ?? [])],
  };
}

export function emitAutoArchiveNotification(
  notification: AutoArchiveNotification,
): void {
  autoArchiveResultListener?.(notification);
}

async function revalidateInactivity(
  candidate: AutoArchiveCandidate,
): Promise<CurrentAutoArchivePolicy> {
  const evaluatedAt = Date.now();
  const policy = await resolveCurrentAutoArchivePolicy(
    candidate,
    evaluatedAt,
    defaultDependencies,
  );
  let committedAt: number | null;
  try {
    committedAt = await readChatActivityAt(candidate);
  } catch (error) {
    logMainProcessWarn(
      'Auto Delete stopped: the last chat activity could not be read',
      error,
    );
    throw new WorkspaceTargetAutoArchiveExcludedError();
  }
  if (
    committedAt !== null &&
    committedAt > inactiveUntil(candidate, evaluatedAt)
  )
    throw new WorkspaceTargetAutoArchiveExcludedError();
  return policy;
}

const defaultDependencies: AutoArchiveDependencies = {
  listSidebarItems: async () => {
    const { items } = await readAllSidebarItems();
    return items;
  },
  reconcileAttention: reconcileAutoDeleteIncidents,
  readAttention: (workspaceIds) =>
    listAutoDeleteRecoveryCandidates(workspaceIds).catch((error: unknown) => {
      logMainProcessWarn('Could not read Auto Delete attention', error);
      return [];
    }),
  readWorkEntries: readWorkEntriesFile,
  listWorkEntryChatSummaries,
  readAppAdvisorSettings: readAppAdvisorWorkspaceSettings,
  readCustomBotRetention: async (botId) => {
    try {
      const { readBotSettings } = await import('../bots/bot-settings');
      const settings = await readBotSettings(botId);
      return {
        archiveRetentionDays: settings.archiveRetentionDays,
        autoArchiveDays: settings.autoArchiveDays,
      };
    } catch (error) {
      logMainProcessWarn('Could not read a Bot’s chat retention', error);
      return null;
    }
  },
  listWatchers: () =>
    getAppAdvisorWatcherService().list(undefined, 'autoArchive'),
  listAutomations: () => getAutomationsService().listForRemoval(),
  archive: (candidate) =>
    removeWorkspaceTarget(
      candidate,
      {
        mode: 'delete',
        teardown: 'error',
        branch: { kind: 'preference' },
      },
      'auto-delete',
      () => revalidateInactivity(candidate),
    ),
  isRuntimeBusy: isAutoArchiveRuntimeBusy,
  readChatActivityAt,
  touch: (workspaceId, targetId, now) =>
    touchWorkspaceTarget(workspaceId, targetId, now),
  onResult: (result) => {
    if (result.status === 'attention') return;
    autoArchiveResultListener?.({
      trigger: 'inactivity',
      workspaceId: result.candidate.workspaceId,
      workspaceName: result.candidate.workspaceName,
      targetId: result.candidate.targetId,
      targetName: result.candidate.targetName,
      surface: result.candidate.surface,
      inactivityDays: result.candidate.inactivityDays,
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
      ...(result.appError ? { appError: result.appError } : {}),
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
    });
    if (result.status === 'failure') {
      // eslint-disable-next-line no-console
      console.warn('Auto Delete failed.', {
        workspaceId: result.candidate.workspaceId,
        targetId: result.candidate.targetId,
        error: result.error,
      });
    }
  },
};

export type WorkspaceTargetBusyReason =
  | 'watcher'
  | 'scheduled workflow'
  | 'unavailable scheduled workflow'
  | 'scheduled workflow check'
  | 'split operation'
  | 'background work'
  | 'answer from the background service'
  | 'agent'
  | 'workflow'
  | 'terminal'
  | 'script'
  | 'hook'
  | 'recent chat change'
  | 'unreadable chat'
  | 'unreadable chat history';

export async function workspaceTargetBusyReasons(
  candidate: AutoArchiveCandidate,
  deps: Pick<
    AutoArchiveDependencies,
    | 'listWatchers'
    | 'listAutomations'
    | 'isRuntimeBusy'
    | 'listWorkEntryChatSummaries'
  > = defaultDependencies,
  knownChatOwners?: ReadonlyMap<string, string>,
  idleChatWatchersHold = true,
): Promise<WorkspaceTargetBusyReason[]> {
  const chatOwners = new Map(knownChatOwners);
  if (
    !knownChatOwners &&
    (candidate.surface === 'cowork' || candidate.surface === 'app-advisor')
  ) {
    for (const summary of await deps.listWorkEntryChatSummaries(
      candidate.workspaceId,
    )) {
      for (const chat of summary.chats)
        chatOwners.set(`${candidate.workspaceId}\0${chat.id}`, summary.entryId);
    }
  }
  const [watchers, automations] = await Promise.all([
    deps.listWatchers(),
    deps.listAutomations(),
  ]);
  const key = targetKey(candidate.workspaceId, candidate.targetId);
  const running = new Set(
    automations.recentRuns
      .filter(automationRunHoldsActivity)
      .map((run) => run.activityId),
  );
  const reasons: WorkspaceTargetBusyReason[] = [];
  if (
    collectWatcherTargetKeys(
      watchers,
      chatOwners,
      idleChatWatchersHold
        ? undefined
        : {
            live: new Set(
              liveSessions().map(
                (session) => `${session.projectId}\0${session.chatId}`,
              ),
            ),
            now: Date.now(),
          },
    ).has(key)
  )
    reasons.push('watcher');
  if (
    scheduleNamesCandidate(
      collectScheduledAutomationTargetKeys(automations.activities, running),
      candidate,
    )
  )
    reasons.push('scheduled workflow');
  if (
    isSplitLocked(candidate.workspaceId, candidate.targetId) ||
    isSplitDestinationWorktreeClaimed(candidate.workspaceId, candidate.targetId)
  )
    reasons.push('split operation');
  if (!reasons.length) {
    try {
      if (deps.isRuntimeBusy === isAutoArchiveRuntimeBusy)
        reasons.push(...(await runtimeBusyReasons(candidate)));
      else if (await deps.isRuntimeBusy(candidate))
        reasons.push('background work');
    } catch (error) {
      if (
        idleChatWatchersHold ||
        !(error instanceof DaemonChatWorkUnavailableError)
      )
        throw error;
      reasons.push(
        error.lasting
          ? 'unreadable chat'
          : 'answer from the background service',
      );
    }
  }
  if (!reasons.length && automations.interrupted)
    reasons.push('scheduled workflow check');
  if (
    !reasons.length &&
    automations.unavailable?.length &&
    scheduleNamesCandidate(
      collectScheduledAutomationTargetKeys(
        [...automations.activities, ...automations.unavailable],
        running,
      ),
      candidate,
    )
  )
    reasons.push('unavailable scheduled workflow');
  if (!reasons.length && !idleChatWatchersHold && !candidate.recoveryOnly) {
    const hold = await chatCommitHold({
      projectId: candidate.workspaceId,
      worktreeId: candidate.targetId,
    });
    if (hold) reasons.push(hold);
  }
  return reasons;
}

export async function applyAutoArchive(
  now = Date.now(),
  deps: AutoArchiveDependencies = defaultDependencies,
): Promise<AutoArchiveResult[]> {
  const items = await deps.listSidebarItems();
  await deps.reconcileAttention?.(items.map((item) => item.id));
  const candidates = await collectAutoArchiveCandidates({
    ...deps,
    listSidebarItems: () => Promise.resolve(items),
  });
  const due = candidates.filter((candidate) => {
    const activityAt = candidate.lastTouchedAt ?? candidate.createdAt;
    return (
      isValidTimestamp(activityAt) &&
      Date.parse(activityAt) <= inactiveUntil(candidate, now)
    );
  });
  if (due.length === 0) return [];

  const chatOwners = new Map<string, string>();
  const ownerErrors = new Map<
    string,
    { error: unknown; appError: AppError | undefined }
  >();
  for (const workspaceId of Array.from(
    new Set(
      due
        .filter(
          (candidate) =>
            candidate.surface === 'cowork' ||
            candidate.surface === 'app-advisor',
        )
        .map((candidate) => candidate.workspaceId),
    ),
  )) {
    try {
      const summaries = await deps.listWorkEntryChatSummaries(workspaceId);
      for (const summary of summaries) {
        for (const chat of summary.chats) {
          chatOwners.set(`${workspaceId}\0${chat.id}`, summary.entryId);
        }
      }
    } catch (error) {
      ownerErrors.set(workspaceId, {
        error,
        appError: autoArchiveAppError(error),
      });
    }
  }
  const results: AutoArchiveResult[] = [];
  for (const candidate of due) {
    const refreshBusyTarget = async (activityAt = now): Promise<void> => {
      try {
        await deps.touch(candidate.workspaceId, candidate.targetId, activityAt);
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn('Failed to refresh busy Auto Delete target.', {
          workspaceId: candidate.workspaceId,
          targetId: candidate.targetId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const ownerFailure =
      candidate.surface === 'cowork' || candidate.surface === 'app-advisor'
        ? ownerErrors.get(candidate.workspaceId)
        : undefined;
    let chatActivityAt: number | null;
    try {
      chatActivityAt = (await deps.readChatActivityAt?.(candidate)) ?? null;
    } catch (error) {
      logMainProcessWarn(
        'Skipped an Auto Delete target this sweep: its last chat activity could not be read',
        error,
      );
      continue;
    }
    if (
      chatActivityAt !== null &&
      chatActivityAt > inactiveUntil(candidate, now)
    ) {
      await refreshBusyTarget(chatActivityAt);
      continue;
    }
    try {
      if (ownerFailure) throw ownerFailure.error;
      let busy: WorkspaceTargetBusyReason[] = [];
      const outcome = await withWorkspaceTargetAutoArchiveLease(
        candidate.workspaceId,
        candidate.targetId,
        async () => {
          busy = await workspaceTargetBusyReasons(candidate, deps, chatOwners);
          if (!busy.length) return deps.archive(candidate);
        },
      );
      if (busy.length) {
        if (
          !busy.includes('unavailable scheduled workflow') &&
          !busy.includes('scheduled workflow check')
        )
          await refreshBusyTarget();
        continue;
      }
      if (outcome?.status === 'obsolete') continue;
      const result: AutoArchiveResult = {
        candidate,
        status: outcome?.status ?? 'success',
        ...(outcome?.status === 'attention'
          ? { recovery: outcome.recovery }
          : {}),
        ...(outcome?.status === 'success' && outcome.warnings?.length
          ? { warnings: outcome.warnings }
          : {}),
      };
      results.push(result);
      deps.onResult(result);
    } catch (error) {
      if (error instanceof DaemonChatWorkUnavailableError) {
        logMainProcessWarn(
          'Skipped an Auto Delete target this sweep: its running chats could not be read',
          error.failure,
        );
        continue;
      }
      if (
        error instanceof RemovalFenceUnavailableError ||
        isRepeatedFenceRefusal(error)
      )
        continue;
      if (
        error instanceof WorkspaceTargetAutoArchiveExcludedError ||
        error instanceof LiveDelegationsError
      ) {
        await refreshBusyTarget();
        continue;
      }
      const result: AutoArchiveResult = {
        candidate,
        status: 'failure',
        error: error instanceof Error ? error.message : String(error),
        appError: ownerFailure?.appError ?? autoArchiveAppError(error),
      };
      results.push(result);
      deps.onResult(result);
    }
  }
  return results;
}

export function shouldTouchAutoArchiveTargetsForTerminalEvent(
  type: WorkerTerminalEventType,
): boolean {
  return type !== 'output';
}

export function createActiveTargetActivityTracker(deps: {
  collectActiveTargetKeys: () => Set<string>;
  touch: (
    workspaceId: string,
    targetId: string,
    touchedAt: number,
  ) => Promise<void>;
  now: () => number;
}): () => void {
  let previousActiveTargetKeys = new Set<string>();
  return (): void => {
    const currentActiveTargetKeys = deps.collectActiveTargetKeys();
    const targetsToTouch = new Set(
      Array.from(previousActiveTargetKeys).concat(
        Array.from(currentActiveTargetKeys),
      ),
    );
    previousActiveTargetKeys = currentActiveTargetKeys;
    const touchedAt = deps.now();
    for (const key of Array.from(targetsToTouch)) {
      const separator = key.indexOf('\0');
      void deps
        .touch(key.slice(0, separator), key.slice(separator + 1), touchedAt)
        .catch(() => undefined);
    }
  };
}

export function collectActiveAutoArchiveTargetKeys(): Set<string> {
  const targets = new Set<string>();
  for (const session of liveSessions())
    targets.add(targetKey(session.projectId, session.worktreeId));
  for (const handle of getActivePipelineExecutionHandles()) {
    const state = handle.getState();
    if (state.project_id && state.worktree_id) {
      targets.add(targetKey(state.project_id, state.worktree_id));
    }
  }
  for (const target of workerTerminal.runningWorktrees()) {
    targets.add(targetKey(target.projectId, target.worktreeId));
  }
  for (const target of listTrackedShellScripts()) {
    targets.add(targetKey(target.projectId, target.worktreeId));
  }
  for (const target of listActiveHookRunTargets()) {
    targets.add(targetKey(target.projectId, target.worktreeId));
  }
  for (const entry of listDelegationActivity()) {
    const chat = parseDelegationSessionKey(entry.sessionKey);
    if (chat) targets.add(targetKey(chat.projectId, chat.worktreeId));
  }
  for (const target of listBackgroundWorkTargets()) {
    if (target.blocksClose) {
      targets.add(targetKey(target.projectId, target.worktreeId));
    }
  }
  return new Set(
    Array.from(targets).filter(
      (target) => !isWorkspaceTargetAutoArchiveTeardown(target),
    ),
  );
}

export async function touchActiveAutoArchiveTargets(
  now = Date.now(),
): Promise<void> {
  const touches: Promise<void>[] = [];
  for (const activeTargetKey of Array.from(
    collectActiveAutoArchiveTargetKeys(),
  )) {
    const separator = activeTargetKey.indexOf('\0');
    touches.push(
      touchWorkspaceTarget(
        activeTargetKey.slice(0, separator),
        activeTargetKey.slice(separator + 1),
        now,
      ).catch(() => undefined),
    );
  }
  await Promise.all(touches);
}

export function startDrainableAutoArchiveSweeps(params: {
  sweep: () => Promise<unknown>;
  intervalMs: number;
  onError: (error: unknown) => void;
}): () => Promise<void> {
  let stopped = false;
  let activeSweep: Promise<void> | null = null;
  const runSweep = (): void => {
    if (stopped || activeSweep) return;
    try {
      activeSweep = params
        .sweep()
        .then(() => undefined)
        .catch(params.onError)
        .finally(() => {
          activeSweep = null;
        });
    } catch (error) {
      params.onError(error);
    }
  };
  runSweep();
  const timer = setInterval(runSweep, params.intervalMs);
  timer.unref?.();
  return async (): Promise<void> => {
    stopped = true;
    clearInterval(timer);
    await activeSweep;
  };
}

export interface AutoArchiveSchedulerController {
  stopScheduling: () => Promise<void>;
  disposeActivitySubscriptions: () => void;
}

export function startAutoArchiveScheduler(): AutoArchiveSchedulerController {
  const touchActiveTargets = createActiveTargetActivityTracker({
    collectActiveTargetKeys: collectActiveAutoArchiveTargetKeys,
    touch: touchWorkspaceTarget,
    now: Date.now,
  });
  const unsubscribers = [
    subscribeChatSessionActivity(touchActiveTargets),
    subscribeToActiveCountChange(touchActiveTargets),
    workerTerminal.addEventListener((event) => {
      if (shouldTouchAutoArchiveTargetsForTerminalEvent(event.type)) {
        touchActiveTargets();
      }
    }),
    subscribeTrackedScriptsChanged(touchActiveTargets),
    subscribeActiveHookRunsChanged(touchActiveTargets),
    subscribeDelegationActivity(touchActiveTargets),
    subscribeBackgroundWork(touchActiveTargets),
    registerDaemonChatCommitStep({
      name: 'workspace activity',
      onCommit: ({ workspaceId, worktreeId, event }) =>
        touchWorkspaceTargetAfterCommit(
          workspaceId,
          worktreeId,
          event.occurredAt,
        ),
    }),
  ];
  touchActiveTargets();
  const stopSweeps = startDrainableAutoArchiveSweeps({
    sweep: applyAutoArchive,
    intervalMs: AUTO_ARCHIVE_SWEEP_INTERVAL_MS,
    onError: (error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn('Failed to apply Auto Delete.', error);
    },
  });
  return {
    stopScheduling: stopSweeps,
    disposeActivitySubscriptions: (): void => {
      unsubscribers.forEach((unsubscribe) => unsubscribe());
    },
  };
}
