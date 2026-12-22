import { randomUUID } from 'node:crypto';
import type { AutoDeleteAttention } from '@canopy/protocol/remote-control/shell/auto-delete-attention';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { AutoDeleteInspectionError } from '../auto-delete-inspection-error';
import {
  autoArchiveAppError,
  autoArchiveFailureMessage,
} from '../auto-archive-error';
import {
  listAutoDeleteAttention,
  subscribeAutoDeleteAttention,
} from '../auto-delete-attention';
import { formatWorktreeRecoveryReason } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import {
  DEFAULT_WORK_ENTRY_AUTO_DELETE_TEARDOWN,
  DEFAULT_WORK_ENTRY_AUTO_DELETE_UNMERGED_BRANCH,
  WORK_ENTRY_AUTO_DELETE_SETTLE_MS,
  formatWorkEntryAutoDeleteWaitingFor,
  type WorkEntryAutoDeleteArm,
  type WorkEntryAutoDeleteBranchOption,
  type WorkEntryAutoDeleteMode,
  type WorkEntryAutoDeleteTeardown,
  type WorkEntryAutoDeleteWorkspaceSnapshot,
  type WorkEntryAutoDeleteRowState,
  type WorkEntryAutoDeleteDisarmRequest,
  type WorkEntryAutoDeleteResolveBranchRequest,
} from '@canopy/protocol/work-entry-auto-delete';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  IPC_CHANNELS,
} from '@canopy/desktop-shared/types';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { subscribeChatSessionActivity } from '@canopy/core-runtime/node/agent/session';
import {
  LiveDelegationsError,
  subscribeDelegationActivity,
} from '@canopy/core-runtime/node/agent/session';
import { subscribeBackgroundWork } from '@canopy/core-runtime/node/agent/session';
import { subscribeToActiveCountChange } from '../../pipelines/pipeline-execution-registry';
import { workerTerminal } from '../../terminal/worker-terminal';
import { getAutomationsService } from '../../automations/service';
import {
  isSplitLocked,
  isSplitDestinationWorktreeClaimed,
} from '../../services/split-lock-service';
import { desktopChatReader, readChatTabRow } from '../chat-snapshot-reader';
import { peekDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import { getAdmittedChatStateService } from '../../services/chat-state-service';
import { getResumeQueue } from '../../services/resume-queue-host';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import { outsideStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import { createElectronExecutionRuntime } from '../../pipelines/execution-runtime';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES,
  WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES,
} from '@canopy/protocol/canopy-core';
import {
  readAllSidebarItemsSnapshot,
  type SidebarItemsSnapshot,
  type WorkspaceIndexAuthority,
} from '../sidebar-items';
import { readWorkEntriesFile } from '../cowork-work-entries-file';
import {
  readPreferencesFileDetailed,
  type PreferencesAuthorityRead,
} from '../preferences-store';
import { getWorkspaceWorktreeDir } from '../paths';
import {
  isHandledMergeLimitError,
  mergeKey,
  mergedCheckoutState,
  readArchiveOnMerge,
  recordMergeAndArm,
  writeArchiveOnMerge,
  type ArchiveOnMergeRecords,
} from './archive-on-merge';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';
import { readLocalBranchMergeState } from '../git';
import {
  autoArchiveBranchesMatch,
  readAutoArchiveBranches,
} from '../auto-archive-branches';
import { resolveWorkspaceReferenceRepoPath } from '../workspace-reference-repo';
import { IdentifierValidationError, validateId } from '../validation';
import { sendToAllWindows } from '../window-send';
import { subscribeTrackedScriptsChanged } from '../script-runner';
import { subscribeActiveHookRunsChanged } from '../hook-runner';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../main-process-logging';
import {
  collectActiveAutoArchiveTargetKeys,
  collectScheduledAutomationTargetKeys,
  workspaceTargetBusyReasons,
  removeWorkspaceTarget,
  inspectAutoDeleteRecovery,
  recordCurrentAutoDeleteAttention,
  emitAutoArchiveNotification,
  shouldTouchAutoArchiveTargetsForTerminalEvent,
  type AutoArchiveCandidate,
  type WorkspaceTargetRemovalOutcome,
  type WorkspaceTargetRemovalPolicy,
} from '../auto-archive';
import {
  withWorkspaceTargetAutoArchiveLease,
  WorkspaceTargetAutoArchiveExcludedError,
  isWorkspaceTargetRemovalPending,
} from '../workspace-target-exclusion';
import {
  disarmStoredArm,
  guardArmsFile,
  readArms as readStoredArms,
  resolveStoredArmBranch,
  upsertStoredArm,
  writeArms,
  withArmWriter,
} from './store';
import { isCustomBotProject } from '../../bots/bot-entry-guard';
import { subscribeAutoDeleteActivity } from './activity';
import {
  filterBlockingDestructiveRecoveries,
  readDestructiveRecovery,
} from '../w5-destructive-recovery';

export interface ArmWorkEntryAutoDeleteInput {
  workspaceId: string;
  targetId: string;
  chatId: string;
  /** The arming chat's own scope when it differs from the target. */
  chatScope?: { projectId: string; worktreeId: string };
  enabled: boolean;
  archive?: boolean;
  teardown?: WorkEntryAutoDeleteTeardown;
  unmergedLocalBranchDelete?: WorkEntryAutoDeleteBranchOption;
  /** The tool call's; once aborted, the call stores nothing and removes nothing. */
  signal?: AbortSignal;
}
export interface WorkEntryAutoDeleteToolResult {
  ok: boolean;
  message: string;
}

const idleSince = new Map<string, number>();
const armedKeys = new Set<string>();
/**
 * Workspaces whose persisted auto-delete state changed but could not be
 * broadcast (for example, the daemon disconnected right after committing
 * the last arm's disarm). The scheduler keeps publishing these until a
 * broadcast succeeds so the sidebar never retains a stale row.
 */
const pendingBroadcastWorkspaces = new Set<string>();
/**
 * Targets whose removal is in progress, by mode; projected, never persisted.
 * An agent's immediate removal has no stored arm, so this is the only row.
 */
const removingKeys = new Map<string, WorkEntryAutoDeleteMode>();
let requestEvaluation: (() => void) | undefined;
let schedulePendingBroadcastRetry: ((workspaceId: string) => void) | undefined;
const READ_FAILURE_BACKOFF_INITIAL_MS = 1_000;
const READ_FAILURE_BACKOFF_MAX_MS = 30_000;
const DISCOVERY_BACKOFF_KEY = '\0discovery';
const SNAPSHOT_LIST_CONCURRENCY = 8;

class DegradedSidebarReadError extends Error {
  constructor(workspaceId: string) {
    super(`Workspace ${workspaceId} sidebar read is temporarily degraded`);
    this.name = 'DegradedSidebarReadError';
  }
}

class ArmPersistenceError extends Error {
  /** The persistence failure (not `cause`: lib targets disagree on Error.cause). */
  readonly failure: unknown;
  constructor(failure: unknown) {
    super(
      failure instanceof Error
        ? failure.message
        : 'Work entry auto-delete arm persistence failed',
    );
    this.name = 'ArmPersistenceError';
    this.failure = failure;
  }
}

class HandledMergeLimitError extends Error {
  constructor() {
    super(
      `Archive on merge handled records reached the maximum of ${WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES} entries.`,
    );
    this.name = 'HandledMergeLimitError';
  }
}

const isAuthoritativeWorkspaceRead = (
  authority: WorkspaceIndexAuthority | undefined,
): boolean => authority === 'ok' || authority === 'absent';

function isWorkspaceReadAuthoritative(
  sidebarSnapshot: SidebarItemsSnapshot,
  workspaceId: string,
): boolean {
  if (
    sidebarSnapshot.file.stale ||
    !isAuthoritativeWorkspaceRead(sidebarSnapshot.indexAuthority)
  )
    return false;
  const reads = sidebarSnapshot.workspaceReads.get(workspaceId);
  if (!reads && !isAuthoritativeWorkspaceRead(sidebarSnapshot.authority))
    return false;
  if (
    reads?.manifest !== undefined &&
    !isAuthoritativeWorkspaceRead(reads.manifest)
  )
    return false;
  if (
    reads?.worktrees !== undefined &&
    !isAuthoritativeWorkspaceRead(reads.worktrees)
  )
    return false;
  if (
    sidebarSnapshot.indexedWorkspaceIds.includes(workspaceId) &&
    !sidebarSnapshot.file.items.some((item) => item.id === workspaceId)
  )
    return false;
  return true;
}

/** DOMException is not an `Error` instance in every realm, so match by name. */
const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'name' in error &&
  error.name === 'AbortError';

function noteUncertainMutation(
  workspaceId: string,
  signal: AbortSignal | undefined,
  error: unknown,
): void {
  if (signal?.aborted && isAbortError(error)) return;
  pendingBroadcastWorkspaces.add(workspaceId);
  schedulePendingBroadcastRetry?.(workspaceId);
}
/** Custom Bot arms the sweeper last skipped; logged once until they pass. */
const refusedBotKeys = new Set<string>();
const keyOf = (workspaceId: string, targetId: string): string =>
  `${workspaceId}\0${targetId}`;
/** Where the arming chat lives: its recorded scope, else the target. */
const armedByScope = (
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm,
): { projectId: string; worktreeId: string } => ({
  projectId: arm.armedBy?.projectId ?? workspaceId,
  worktreeId: arm.armedBy?.worktreeId ?? arm.targetId,
});
const ARMED_BY_CHAT_READER = desktopChatReader('work-entry-auto-delete');
/**
 * The arming chat's tab row through the runtime's snapshot route. Before the
 * runtime is set, and after quit clears it while a renderer can still list
 * arms, main's in-process chat state answers when it is admitted. Under the
 * daemon route (CAN-9908) main builds no chat state, so there is no row: the
 * arm shows no chat title and no report is delivered.
 */
const readArmedByTab = async (
  scope: { projectId: string; worktreeId: string },
  chatId: string,
): Promise<{
  tabs: ReadonlyArray<{ id: string; title: string; readOnly?: boolean }>;
}> => {
  if (peekDesktopCanopyRuntime())
    return readChatTabRow(scope, chatId, ARMED_BY_CHAT_READER);
  const service = getAdmittedChatStateService();
  return service
    ? service.getCompatibilityTabs(scope, { chatIds: [] })
    : { tabs: [] };
};
const describe = (candidate: AutoArchiveCandidate): string =>
  `${candidate.surface === 'single-repo' || candidate.surface === 'multi-repo' ? 'worktree' : 'work entry'} “${candidate.targetName}”`;

async function readAttention(
  ...args: Parameters<typeof listAutoDeleteAttention>
): Promise<AutoDeleteAttention[]> {
  return listAutoDeleteAttention(...args).catch((error: unknown) => {
    logMainProcessWarn('Could not read Auto Delete attention', error);
    return [];
  });
}

function validateTarget(request: WorkEntryAutoDeleteDisarmRequest): void {
  validateId(request.workspaceId, 'workspaceId');
  validateId(request.targetId, 'targetId');
}

/**
 * Why an agent-supplied target cannot name an item, as refusal text. Agent IDs
 * are input, so a malformed one is a refusal, never an internal error.
 */
function invalidTargetReason(
  target: WorkEntryAutoDeleteDisarmRequest,
): string | undefined {
  try {
    validateTarget(target);
    return undefined;
  } catch (error) {
    if (!(error instanceof IdentifierValidationError)) throw error;
    return 'projectId and worktreeId must be the IDs that projects.list and projects.list_tasks return, in lowercase letters, digits and hyphens';
  }
}

interface RemovalOptions {
  workspaceId: string;
  targetId: string;
  mode: WorkEntryAutoDeleteMode;
  teardown?: WorkEntryAutoDeleteTeardown;
  unmergedLocalBranchDelete?: WorkEntryAutoDeleteBranchOption;
}

/** The arm an agent's options describe; `keep` is stored as a kept answer. */
async function buildArm(
  options: RemovalOptions,
  candidate: AutoArchiveCandidate,
  armedBy: WorkEntryAutoDeleteArm['armedBy'],
): Promise<WorkEntryAutoDeleteArm> {
  const keep = options.unmergedLocalBranchDelete === 'keep';
  const forceBranchPins =
    options.unmergedLocalBranchDelete === 'force' &&
    (candidate.surface === 'single-repo' || candidate.surface === 'multi-repo')
      ? (
          await readAutoArchiveBranches(
            options.workspaceId,
            options.targetId,
            candidate.surface,
            candidate.worktree,
          )
        ).flatMap(({ repoId, branchName }) =>
          branchName === undefined ? [] : [{ repoId, branchName }],
        )
      : undefined;
  return {
    targetId: candidate.targetId,
    targetKind: candidate.worktree ? 'worktree' : 'work-entry',
    mode: options.mode,
    teardown: options.teardown ?? DEFAULT_WORK_ENTRY_AUTO_DELETE_TEARDOWN,
    unmergedLocalBranchDelete:
      options.unmergedLocalBranchDelete === 'keep' ||
      options.unmergedLocalBranchDelete === undefined
        ? DEFAULT_WORK_ENTRY_AUTO_DELETE_UNMERGED_BRANCH
        : options.unmergedLocalBranchDelete,
    ...(keep ? { branchAnswer: 'keep-branch' as const } : {}),
    state: 'armed',
    armedAt: new Date().toISOString(),
    forceBranchPins,
    ...(armedBy ? { armedBy } : {}),
    identity: {
      createdAt: candidate.createdAt,
      ...(candidate.worktree
        ? {
            branchName: candidate.worktree.branchName,
            uuid: candidate.worktree.uuid,
          }
        : {}),
    },
  };
}

type CandidateLookupResult =
  | {
      readonly status: 'found';
      readonly candidate: AutoArchiveCandidate;
      readonly authoritative: boolean;
    }
  | { readonly status: 'absent' }
  | { readonly status: 'degraded' };

async function lookupCandidate(
  workspaceId: string,
  targetId: string,
  expectedIdentity?: WorkEntryAutoDeleteArm['identity'],
  preloadedSidebarSnapshot?: SidebarItemsSnapshot,
): Promise<CandidateLookupResult> {
  const sidebarSnapshot =
    preloadedSidebarSnapshot ??
    (await readAllSidebarItemsSnapshot({ persistRemovalCleanup: false }));
  const item = sidebarSnapshot.file.items.find((row) => row.id === workspaceId);
  const workspaceAuthoritative = isBotProjectId(workspaceId)
    ? true
    : isWorkspaceReadAuthoritative(sidebarSnapshot, workspaceId);
  if (isBotProjectId(workspaceId) || item?.type === 'cowork') {
    if (!workspaceAuthoritative) return { status: 'degraded' };
    let entriesFile: Awaited<ReturnType<typeof readWorkEntriesFile>>;
    try {
      entriesFile = await readWorkEntriesFile(workspaceId, { strict: true });
    } catch {
      return { status: 'degraded' };
    }
    const entry = entriesFile.entries.find((row) => row.id === targetId);
    if (!entry) return { status: 'absent' };
    return {
      status: 'found',
      authoritative: true,
      candidate: {
        surface:
          // Default Bot only: only the Orchestrator has its own auto-archive surface.
          workspaceId === APP_ADVISOR_PROJECT_ID ? 'app-advisor' : 'cowork',
        workspaceId,
        workspaceName: item?.name ?? 'Orchestrator',
        targetId,
        targetName: entry.title?.trim() || entry.summary?.title || entry.id,
        createdAt: entry.createdAt,
        lastTouchedAt: entry.lastTouchedAt,
        inactivityDays: 0,
      },
    };
  }
  if (!item) {
    return workspaceAuthoritative
      ? { status: 'absent' }
      : { status: 'degraded' };
  }
  const worktree = item.worktrees.find((row) =>
    isSavedReferenceOfWorktreeRow(row, targetId),
  );
  if (!worktree) {
    if (expectedIdentity) {
      const [incident] = await readAttention([workspaceId], {
        worktreeId: targetId,
        createdAt: expectedIdentity.createdAt,
      });
      if (incident && incident.kind === 'worktree') {
        return {
          status: 'found',
          authoritative: workspaceAuthoritative,
          candidate: {
            surface: item.type,
            workspaceId,
            workspaceName: item.name,
            targetId,
            targetName: incident.worktreeName,
            createdAt: incident.createdAt,
            inactivityDays: 0,
            recoveryOnly: true,
          },
        };
      }
    }
    return workspaceAuthoritative
      ? { status: 'absent' }
      : { status: 'degraded' };
  }
  return {
    status: 'found',
    authoritative: workspaceAuthoritative,
    candidate: {
      surface: item.type,
      workspaceId,
      workspaceName: item.name,
      // An arm saved before the UUID switch names the row by its old ID; removal
      // admits only the row's UUID. The arm itself stays under its saved key.
      targetId: worktree.uuid,
      targetName: worktree.label?.trim() || worktree.branchName,
      createdAt: worktree.createdAt,
      lastTouchedAt: worktree.lastTouchedAt,
      inactivityDays: 0,
      worktree,
    },
  };
}

async function candidateFor(
  workspaceId: string,
  targetId: string,
  expectedIdentity?: WorkEntryAutoDeleteArm['identity'],
): Promise<AutoArchiveCandidate | undefined> {
  const lookup = await lookupCandidate(workspaceId, targetId, expectedIdentity);
  return lookup.status === 'found' ? lookup.candidate : undefined;
}

/**
 * The worktree's lifecycle journal slot refuses arming unless it holds a
 * finished, clean removal of an earlier worktree that reused this ID
 * (CAN-7478). A journal of this identity, or of no recorded one, still
 * refuses; an unreadable one throws.
 */
async function hasUnfinishedRemoval(
  candidate: AutoArchiveCandidate,
): Promise<boolean> {
  const { workspaceId, targetId, createdAt } = candidate;
  const journal = await readDestructiveRecovery(workspaceId, targetId);
  return (
    journal !== null &&
    (journal.createdAt === undefined ||
      journal.createdAt === createdAt ||
      (await filterBlockingDestructiveRecoveries([journal], targetId, true))
        .length > 0)
  );
}

async function unavailableReason(
  candidate: AutoArchiveCandidate,
  allowRecovery = false,
): Promise<string | undefined> {
  const { workspaceId, targetId, worktree } = candidate;
  if (isWorkspaceTargetRemovalPending(workspaceId, targetId))
    return 'the worktree is being removed';
  if (!allowRecovery && worktree && (await hasUnfinishedRemoval(candidate)))
    return 'the worktree has an unfinished removal or recovery operation';
  if (
    worktree?.healthIssue ||
    worktree?.splitRecoveryRequired ||
    worktree?.setupPhase === 'git-pending'
  )
    return 'the worktree needs repair or is still being prepared';
  if (
    isSplitLocked(workspaceId, targetId) ||
    isSplitDestinationWorktreeClaimed(workspaceId, targetId)
  )
    return 'the worktree is locked or claimed by a split operation';
  return undefined;
}

/** Saved work may name a live worktree by any of its saved references. */
function namesTarget(
  candidate: AutoArchiveCandidate,
  workspaceId: string | undefined,
  targetId: string | undefined,
): boolean {
  return (
    workspaceId === candidate.workspaceId &&
    targetId !== undefined &&
    (candidate.worktree
      ? isSavedReferenceOfWorktreeRow(candidate.worktree, targetId)
      : targetId === candidate.targetId)
  );
}

async function recurringAutomation(
  candidate: AutoArchiveCandidate,
): Promise<string | undefined> {
  const { activities } = await getAutomationsService().list();
  const activity = activities.find(
    (activity) =>
      activity.enabled &&
      activity.schedule.kind === 'cron' &&
      [...collectScheduledAutomationTargetKeys([activity], new Set())].some(
        (key) => {
          const [workspaceId, targetId] = key.split('\0');
          return namesTarget(candidate, workspaceId, targetId);
        },
      ),
  );
  return activity
    ? `the scheduled workflow “${activity.name}” runs repeatedly in this ${candidate.worktree ? 'worktree' : 'work entry'}, so it would never be idle. Remove or retarget the workflow first`
    : undefined;
}

function sameIdentity(
  candidate: AutoArchiveCandidate,
  arm: WorkEntryAutoDeleteArm,
): boolean {
  return (
    candidate.createdAt === arm.identity.createdAt &&
    (candidate.recoveryOnly ||
      candidate.worktree?.branchName === arm.identity.branchName) &&
    // An arm saved before the UUID was recorded matches by the fields above.
    (candidate.recoveryOnly ||
      arm.identity.uuid === undefined ||
      candidate.worktree?.uuid === arm.identity.uuid) &&
    (Boolean(candidate.worktree) || candidate.recoveryOnly === true) ===
      (arm.targetKind === 'worktree')
  );
}

async function waitingFor(
  candidate: AutoArchiveCandidate,
): Promise<string | undefined> {
  const counts: Record<string, number> = {};
  // An arm asked for removal: a chat watcher on an idle chat doesn't hold it.
  for (const reason of await workspaceTargetBusyReasons(
    candidate,
    undefined,
    undefined,
    false,
  ))
    counts[reason] = (counts[reason] ?? 0) + 1;
  const resumes = await pendingResumes(candidate);
  if (resumes) counts['interrupted turn'] = resumes;
  return formatWorkEntryAutoDeleteWaitingFor(counts);
}

/**
 * Interrupted chat turns and paused pipeline runs queued to resume keep their
 * target; removal would delete the state they resume from. Unreadable state
 * counts as busy.
 */
async function pendingResumes(
  candidate: AutoArchiveCandidate,
): Promise<number> {
  try {
    const queue = getResumeQueue();
    await queue.initialize();
    let count = 0;
    for (const entry of queue.snapshot().entries) {
      if (entry.status !== 'waiting' && entry.status !== 'resuming') continue;
      const target = entry.target;
      if (target.kind === 'chat') {
        if (namesTarget(candidate, target.projectId, target.worktreeId))
          count += 1;
        continue;
      }
      const state = await loadExecutionState(
        target.executionId,
        createElectronExecutionRuntime().executionsDir,
      );
      // A missing state is reconciled as skipped by the queue; only a read
      // error (caught below) is unknown and keeps every target.
      if (namesTarget(candidate, state?.project_id, state?.worktree_id))
        count += 1;
    }
    return count;
  } catch {
    return 1;
  }
}

async function snapshot(
  workspaceId: string,
  attention?: readonly AutoDeleteAttention[],
  preloadedSidebarSnapshot?: SidebarItemsSnapshot,
): Promise<WorkEntryAutoDeleteWorkspaceSnapshot> {
  const targets: Record<string, WorkEntryAutoDeleteRowState> = {};
  const arms = await readArms(workspaceId, preloadedSidebarSnapshot);
  const sidebarSnapshot =
    arms.length > 0
      ? (preloadedSidebarSnapshot ??
        (await readAllSidebarItemsSnapshot({ persistRemovalCleanup: false })))
      : undefined;
  const staleArms: WorkEntryAutoDeleteArm[] = [];
  for (const arm of arms) {
    const lookup = await lookupCandidate(
      workspaceId,
      arm.targetId,
      arm.identity,
      sidebarSnapshot,
    );
    const key = keyOf(workspaceId, arm.targetId);
    if (
      lookup.status === 'absent' ||
      (lookup.status === 'found' &&
        lookup.authoritative &&
        !sameIdentity(lookup.candidate, arm))
    ) {
      staleArms.push(arm);
      continue;
    }
    armedKeys.add(key);
    const { armedBy } = arm;
    const title = armedBy
      ? (
          await readArmedByTab(armedByScope(workspaceId, arm), armedBy.chatId)
        ).tabs.find((tab) => tab.id === armedBy.chatId)?.title
      : undefined;
    const waiting =
      lookup.status === 'found' && sameIdentity(lookup.candidate, arm)
        ? await waitingFor(lookup.candidate)
        : undefined;
    targets[arm.targetId] = {
      mode: arm.mode,
      state: arm.state,
      ...(title ? { armedByChatTitle: title } : {}),
      ...(arm.mergedHead ? { origin: 'archive-on-merge' as const } : {}),
      ...(waiting ? { waitingFor: waiting } : {}),
      confirmationId: arm.confirmationId,
      ...(arm.unmergedBranches
        ? { unmergedBranches: arm.unmergedBranches }
        : {}),
      ...(removingKeys.has(key) ? { removing: true } : {}),
    };
  }
  for (const arm of staleArms) {
    const key = keyOf(workspaceId, arm.targetId);
    try {
      await disarmStoredArm(workspaceId, arm.targetId);
    } catch (error) {
      // Retain tracking and queue reconciliation so the scheduler republishes
      // authoritative state if the daemon committed the disarm before failing.
      armedKeys.add(key);
      noteUncertainMutation(workspaceId, undefined, error);
      // Typed so a scheduler pass that reached this through snapshot() backs
      // off and re-reads instead of treating it as a target failure that
      // disarms the arm it was evaluating.
      throw new ArmPersistenceError(error);
    }
    armedKeys.delete(key);
    idleSince.delete(key);
    pendingBroadcastWorkspaces.add(workspaceId);
  }
  for (const [key, mode] of removingKeys) {
    const [keyWorkspaceId, targetId] = key.split('\0');
    if (keyWorkspaceId === workspaceId && targetId && !targets[targetId])
      targets[targetId] = { mode, state: 'armed', removing: true };
  }
  return {
    workspaceId,
    targets,
    attention: attention ?? (await readAttention([workspaceId])),
  };
}

async function broadcast(workspaceId: string): Promise<void> {
  const snap = await snapshot(workspaceId);
  pendingBroadcastWorkspaces.delete(workspaceId);
  sendToAllWindows(IPC_CHANNELS.workEntryAutoDeleteChanged, snap);
}

/**
 * Publishes an already-committed workspace change to all windows. If reading
 * the post-commit snapshot fails (for example, the daemon disconnected right
 * after committing), retains the workspace in `pendingBroadcastWorkspaces` so
 * the scheduler republishes it on recovery instead of failing a committed IPC.
 */
async function broadcastCommittedWorkspace(workspaceId: string): Promise<void> {
  pendingBroadcastWorkspaces.add(workspaceId);
  try {
    await broadcast(workspaceId);
  } catch (error) {
    logMainProcessWarn(
      'Could not publish committed work entry auto-delete update; will retry',
      error,
    );
    schedulePendingBroadcastRetry?.(workspaceId);
  }
}

async function describeDisarmedTarget(
  workspaceId: string,
  targetId: string,
): Promise<string> {
  try {
    const candidate = await candidateFor(workspaceId, targetId);
    if (candidate) return describe(candidate);
  } catch (error) {
    logMainProcessWarn(
      'Could not resolve disarmed work entry display name',
      error,
    );
  }
  return `work entry “${targetId}”`;
}

/**
 * An arm saved before the UUID switch names its worktree by the old ID. Once
 * the same incarnation's row is listed, it is keyed by the row's UUID, so its
 * lookups, lease and removal all use the ID removal admits. Callers hold the
 * arm writer.
 */
async function readArms(
  workspaceId: string,
  preloadedSidebarSnapshot?: SidebarItemsSnapshot,
): Promise<WorkEntryAutoDeleteArm[]> {
  let arms: WorkEntryAutoDeleteArm[];
  try {
    arms = await readStoredArms(workspaceId);
  } catch (error) {
    if (isAbortError(error) || error instanceof ArmPersistenceError)
      throw error;
    throw new ArmPersistenceError(error);
  }
  if (!arms.some((arm) => arm.targetKind === 'worktree')) return arms;
  const sidebarSnapshot =
    preloadedSidebarSnapshot ??
    (await readAllSidebarItemsSnapshot({ persistRemovalCleanup: false }));
  const item = sidebarSnapshot.file.items.find(
    (candidate) => candidate.id === workspaceId,
  );
  const rows = item && item.type !== 'cowork' ? item.worktrees : [];
  const current = new Map<string, WorkEntryAutoDeleteArm>();
  let changed = false;
  for (const arm of arms) {
    const row =
      arm.targetKind === 'worktree'
        ? rows.find(
            (row) =>
              row.uuid !== arm.targetId &&
              row.createdAt === arm.identity.createdAt &&
              isSavedReferenceOfWorktreeRow(row, arm.targetId),
          )
        : undefined;
    if (!row) {
      current.set(arm.targetId, arm);
      continue;
    }
    changed = true;
    // An arm already keyed by the UUID was set after the switch; it wins.
    if (!arms.some((other) => other.targetId === row.uuid))
      current.set(row.uuid, { ...arm, targetId: row.uuid });
  }
  if (!changed) return arms;
  const next = [...current.values()];
  try {
    await writeArms(workspaceId, next);
  } catch (error) {
    if (isAbortError(error) || error instanceof ArmPersistenceError)
      throw error;
    throw new ArmPersistenceError(error);
  }
  return next;
}

/**
 * A cancelled `signal` commits nothing: the write checks it right before its
 * rename, and the in-memory state and broadcast follow only a written file.
 */
async function replaceArm(
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm | undefined,
  targetId: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await readArms(workspaceId);
    if (arm) await upsertStoredArm(workspaceId, targetId, arm, signal);
    else await disarmStoredArm(workspaceId, targetId, signal);
  } catch (error) {
    noteUncertainMutation(workspaceId, signal, error);
    // A cancellation is the daemon's definite pre-rename answer (a write
    // interrupted after submission arrives as core.runtime.outcomeUnknown),
    // so callers keep seeing AbortError; every other failure is typed so the
    // scheduler backs off and re-reads instead of issuing another mutation.
    if (isAbortError(error) || error instanceof ArmPersistenceError)
      throw error;
    throw new ArmPersistenceError(error);
  }
  const key = keyOf(workspaceId, targetId);
  idleSince.delete(key);
  if (arm) armedKeys.add(key);
  else armedKeys.delete(key);
  await broadcastCommittedWorkspace(workspaceId);
}

async function report(
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm,
  text: string,
): Promise<void> {
  // An "Archive on merge" arm has no chat to tell.
  const { armedBy } = arm;
  if (!armedBy) return;
  try {
    const scope = armedByScope(workspaceId, arm);
    const state = await readArmedByTab(scope, armedBy.chatId);
    if (!state.tabs.some((tab) => tab.id === armedBy.chatId && !tab.readOnly))
      return;
    await getAppAdvisorWatcherService().deliverSystemMessage(
      { ...scope, chatId: armedBy.chatId },
      text,
    );
  } catch (error) {
    logMainProcessWarn('Auto-delete report could not be delivered', error);
  }
}

export async function setWorkEntryAutoDeleteFromAgent(
  input: ArmWorkEntryAutoDeleteInput,
): Promise<WorkEntryAutoDeleteToolResult> {
  return withArmWriter(async () => {
    const invalid = invalidTargetReason(input);
    if (invalid)
      return { ok: false, message: `Auto-delete was not armed: ${invalid}.` };
    validateId(input.chatId, 'chatId');
    if (
      input.targetId === BOT_PRIMARY_SCOPE_ID &&
      botIdForProjectId(input.workspaceId)?.startsWith('bot_')
    ) {
      const { PrimaryChatProtectedError } =
        await import('../../bots/primary-chat');
      throw new PrimaryChatProtectedError('auto_archive');
    }
    const crossScope =
      input.chatScope &&
      (input.chatScope.projectId !== input.workspaceId ||
        input.chatScope.worktreeId !== input.targetId)
        ? input.chatScope
        : undefined;
    if (crossScope) {
      validateId(crossScope.projectId, 'projectId');
      validateId(crossScope.worktreeId, 'worktreeId');
    }
    const refuse = (reason: string): WorkEntryAutoDeleteToolResult => ({
      ok: false,
      message: `Auto-delete was not armed: ${reason}.`,
    });
    if (
      !input.enabled &&
      (input.archive !== undefined ||
        input.teardown !== undefined ||
        input.unmergedLocalBranchDelete !== undefined)
    )
      return refuse('enabled: false cannot be combined with other options');
    if (
      // Default Bot only: its legacy global slot cannot be removed.
      input.workspaceId === APP_ADVISOR_PROJECT_ID &&
      input.targetId === APP_ADVISOR_WORKTREE_ID
    )
      return refuse('the legacy Orchestrator global slot cannot be removed');
    if (isWorkspaceTargetRemovalPending(input.workspaceId, input.targetId))
      return refuse('the worktree is being removed');
    const candidate = await candidateFor(input.workspaceId, input.targetId);
    if (!candidate) return refuse('the work entry no longer exists');
    // An agent may name the worktree by its old ID; arms are keyed by its UUID.
    const targetId = candidate.targetId;
    if (!input.enabled) {
      input.signal?.throwIfAborted();
      await replaceArm(input.workspaceId, undefined, targetId, input.signal);
      return {
        ok: true,
        message: `Auto-delete is off for ${describe(candidate)}.`,
      };
    }
    if (
      !candidate.worktree &&
      (input.teardown !== undefined ||
        input.unmergedLocalBranchDelete !== undefined)
    )
      return refuse(
        'teardown and unmergedLocalBranchDelete are worktree-only options and cannot be used on a work entry',
      );
    const unavailable =
      (await unavailableReason(candidate)) ??
      (await recurringAutomation(candidate));
    if (unavailable) return refuse(unavailable);
    const previous = (await readArms(input.workspaceId)).find(
      (arm) => arm.targetId === targetId,
    );
    const arm = await buildArm(
      {
        ...input,
        mode: input.archive ? 'archive' : 'delete',
      },
      candidate,
      { chatId: input.chatId, ...crossScope },
    );
    let waiting: string | undefined;
    let busyUnknown = false;
    try {
      waiting = await waitingFor(candidate);
    } catch (error) {
      // Unknown is not idle: store the arm and let the scheduler read again.
      logMainProcessWarn('Could not read whether the target is busy', error);
      busyUnknown = true;
    }
    input.signal?.throwIfAborted();
    const onArm =
      waiting || busyUnknown
        ? undefined
        : await removeIdleTargetOnArm(
            input.workspaceId,
            candidate,
            arm,
            input.signal,
          );
    if (onArm?.kind === 'refused')
      return {
        ok: false,
        message: `Auto-${arm.mode} for ${describe(candidate)} was not armed: ${onArm.message} Nothing was changed${previous ? ' and its earlier arm is unchanged' : ''}. To remove it anyway, call again with unmergedLocalBranchDelete: "keep" to keep the local branch or "force" to delete it.`,
      };
    // Until removal starts, a cancel still commits nothing (CAN-9654); a
    // removal that started keeps its result whatever the caller does.
    const writeSignal = onArm?.removalStarted ? undefined : input.signal;
    if (onArm && onArm.kind !== 'armed') {
      // Also publishes the end of the removing row when nothing was armed.
      await replaceArm(input.workspaceId, undefined, targetId, writeSignal);
      return onArm.kind === 'removed'
        ? { ok: true, message: onArm.message }
        : {
            ok: false,
            message: `Auto-${arm.mode} for ${describe(candidate)} did not run: ${onArm.message} It is not armed.`,
          };
    }
    await replaceArm(
      input.workspaceId,
      onArm?.arm ?? arm,
      targetId,
      writeSignal,
    );
    const previousChat = previous?.armedBy;
    const state =
      previous && previousChat
        ? await readArmedByTab(
            armedByScope(input.workspaceId, previous),
            previousChat.chatId,
          )
        : undefined;
    const previousTitle =
      state?.tabs.find((tab) => tab.id === previousChat?.chatId)?.title ??
      previousChat?.chatId;
    const replaced = previous
      ? previousChat
        ? ` Replaced the ${previous.mode} arm from chat “${previousTitle}”.`
        : ` Replaced the ${previous.mode} arm that Delete on merge set.`
      : '';
    const noEffect =
      candidate.worktree &&
      input.unmergedLocalBranchDelete !== undefined &&
      (await readPreferencesFileDetailed()
        .then(
          (read) =>
            read.authority !== 'unreadable' &&
            !read.preferences.deleteBranchOnArchive,
        )
        .catch(() => false));
    // Idle targets were attempted above; the attempt's note names the question.
    const question = waiting
      ? await branchQuestionPreview(input.workspaceId, arm, candidate)
      : undefined;
    requestEvaluation?.();
    return {
      ok: true,
      message: `Auto-${arm.mode === 'archive' ? 'archive' : 'delete'} is armed for ${describe(candidate)}. It will ${arm.mode} when no agents, workflows, or background work are active for 15 seconds.${waiting ? ` Waiting for: ${waiting}.` : ''}${busyUnknown ? ' Whether it is busy could not be read, so it was not removed now; it will be checked again.' : ''}${onArm?.note ? ` ${onArm.note}` : ''}${question ? ` It will then wait for the user to answer in the sidebar: ${question}. To decide now, call again with unmergedLocalBranchDelete: "keep" or "force".` : ''}${replaced}${noEffect ? ' unmergedLocalBranchDelete has no effect because Delete fully merged branches on archive is off; local branches will be kept.' : ''}`,
    };
  });
}

/**
 * Reads an authoritative preferences snapshot (`authority === 'ok'` or
 * `'absent'`). An `'unreadable'` authority (for example, a degraded daemon or
 * fallback last-good copy) throws `ArmPersistenceError` so transient failures
 * never disarm an arm or mark a merge seen-while-off.
 */
async function readAuthoritativePreferences(): Promise<
  PreferencesAuthorityRead['preferences']
> {
  let read: PreferencesAuthorityRead;
  try {
    read = await readPreferencesFileDetailed();
  } catch (error) {
    if (error instanceof ArmPersistenceError) throw error;
    throw new ArmPersistenceError(error);
  }
  if (read.authority === 'unreadable') {
    throw new ArmPersistenceError(
      new Error('Preferences authority is temporarily unreadable'),
    );
  }
  return read.preferences;
}

/**
 * Whether Settings → Git "Delete on merge" applies to this worktree now: the
 * setting is on, the worktree has one repository, and its checkout is clean at
 * the merged head. Arming and removal both ask here. `unknown` means the
 * setting or Git could not be read now, and decides nothing (CAN-10420). Each
 * reason reads as a sentence, since an agent may be shown it.
 */
type ArchiveOnMergeCheck =
  | { readonly kind: 'applies' }
  | {
      readonly kind: 'refused' | 'unknown';
      readonly reason: string;
      readonly error?: unknown;
    };

async function archiveOnMergeCheck(
  candidate: AutoArchiveCandidate,
  mergedHead: string,
): Promise<ArchiveOnMergeCheck> {
  if (candidate.surface !== 'single-repo' || !candidate.worktree)
    return { kind: 'refused', reason: 'not single-repo' };
  try {
    if (!(await readAuthoritativePreferences()).archiveOnMerge)
      return { kind: 'refused', reason: 'setting off' };
  } catch (error) {
    return {
      kind: 'unknown',
      reason: 'the Delete on merge setting could not be read',
      error,
    };
  }
  switch (
    await mergedCheckoutState(
      getWorkspaceWorktreeDir(candidate.workspaceId, candidate.targetId),
      mergedHead,
    )
  ) {
    case 'match':
      return { kind: 'applies' };
    case 'mismatch':
      return {
        kind: 'refused',
        reason: 'checkout not clean at the merged head',
      };
    case 'unknown':
      return { kind: 'unknown', reason: 'Git could not read the checkout' };
  }
}

/**
 * Records a handled merge and, with `arm`, arms its worktree in the same
 * daemon mutation. Records of worktrees no longer listed in a workspace the
 * sidebar lists are dropped; an unlisted workspace keeps its own. The daemon
 * call is idempotent by `merge`, so a failed reply is answered by repeating it
 * once with the same key, never by reading state back; a failure that remains
 * is an ArmPersistenceError and the next refresh repeats it again.
 */
async function recordHandledMerge(
  { since, handled }: ArchiveOnMergeRecords,
  merge: string,
  target: {
    readonly workspaceId: string;
    readonly targetId: string;
    readonly arm?: WorkEntryAutoDeleteArm;
  },
): Promise<{ readonly armed: boolean }> {
  const sidebarSnapshot = await readAllSidebarItemsSnapshot({
    persistRemovalCleanup: false,
  });
  const authoritativeWorkspaces = new Set<string>();
  const liveWorktrees = new Set<string>();
  for (const item of sidebarSnapshot.file.items) {
    if (item.type === 'cowork') continue;
    // Only prune handled merges for workspaces whose sidebar worktree list is
    // authoritative; a degraded projection keeps all existing merge decisions.
    if (!isWorkspaceReadAuthoritative(sidebarSnapshot, item.id)) continue;
    authoritativeWorkspaces.add(item.id);
    for (const row of item.worktrees)
      liveWorktrees.add(mergeKey(item.id, row.uuid, row.createdAt));
  }
  const pruned = handled.filter((row) => {
    const parts = row.split('/');
    const wsId = parts[0] ?? '';
    return (
      !authoritativeWorkspaces.has(wsId) ||
      liveWorktrees.has(mergeKey(...parts.slice(0, 3)))
    );
  });
  const nextHandled = pruned.includes(merge) ? pruned : [...pruned, merge];
  if (nextHandled.length > WORK_ENTRY_AUTO_DELETE_MAX_HANDLED_MERGES) {
    throw new HandledMergeLimitError();
  }
  const kept = new Set(pruned);
  const request = {
    ...target,
    mergeKey: merge,
    since,
    dropHandled: handled.filter((row) => !kept.has(row)),
  };
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await recordMergeAndArm(request);
    } catch (error) {
      if (isHandledMergeLimitError(error)) throw new HandledMergeLimitError();
      lastError = error;
    }
  }
  throw new ArmPersistenceError(lastError);
}

/**
 * The "Archive on merge" cutoff, set to now when none can be read: only
 * merges from then on are armed. Callers hold the arm writer.
 */
async function archiveOnMergeCutoff(): Promise<ArchiveOnMergeRecords> {
  let stored: ArchiveOnMergeRecords | undefined;
  try {
    stored = await readArchiveOnMerge();
  } catch (error) {
    if (error instanceof ArmPersistenceError) throw error;
    throw new ArmPersistenceError(error);
  }
  if (stored) return stored;
  const started = {
    version: 1 as const,
    since: new Date().toISOString(),
    handled: [],
  };
  try {
    await writeArchiveOnMerge(started.since, started.handled);
  } catch (error) {
    if (error instanceof ArmPersistenceError) throw error;
    throw new ArmPersistenceError(error);
  }
  return started;
}

/** The last refusal logged for each merge, so each is logged once. */
const loggedMergeRefusals = new Map<string, string>();

/**
 * Settings → Git "Archive on merge", read from a worktree's stored pull
 * request state on every refresh rather than only on the open → merged edge,
 * so a merge first seen after a restart or a branch rename, or one refused
 * earlier, is still acted on. Each merge of a worktree is handled once: armed,
 * left to an arm already there, or seen while the setting was off; a later
 * disarm, failure or turning the setting on doesn't arm it again. Any other
 * refusal records nothing and is tried again on the next refresh. Merges
 * before the cutoff and a worktree created after its merge (a restored one)
 * are left alone. Returns whether it armed.
 */
export function armArchiveOnMerge(input: {
  workspaceId: string;
  worktreeId: string;
  state: PersistedPrSnapshotFileV1['pr']['state'];
  mergedHead: string;
  mergedAt: string | null;
}): Promise<boolean> {
  const { mergedAt, mergedHead, workspaceId } = input;
  if (
    input.state !== 'merged' ||
    mergedAt === null ||
    invalidTargetReason({ workspaceId, targetId: input.worktreeId })
  )
    return Promise.resolve(false);
  // Like the scheduler, never inherit the poller's storage admission.
  return outsideStorageAdmission(() =>
    withArmWriter(async () => {
      const stored = await archiveOnMergeCutoff();
      const candidate = await candidateFor(workspaceId, input.worktreeId);
      if (
        !candidate?.worktree ||
        !(
          Date.parse(mergedAt) >=
          Math.max(Date.parse(stored.since), Date.parse(candidate.createdAt))
        )
      )
        return false;
      const { targetId } = candidate;
      const merge = mergeKey(
        workspaceId,
        targetId,
        candidate.createdAt,
        mergedHead,
      );
      if (stored.handled.includes(merge)) return false;
      const refuse = (reason: string, error?: unknown): false => {
        if (loggedMergeRefusals.get(merge) !== reason) {
          loggedMergeRefusals.set(merge, reason);
          const message = `Archive on merge skipped ${describe(candidate)}: ${reason}`;
          if (error === undefined) logMainProcessInfo(message);
          else logMainProcessWarn(message, error);
        }
        return false;
      };
      let setting: boolean;
      try {
        setting = (await readAuthoritativePreferences()).archiveOnMerge;
      } catch (error) {
        // Unknown is not off: nothing is recorded, and the next refresh tries again.
        return refuse('setting unreadable', error);
      }
      // Its owner decides, and a merge seen while the setting was off stays
      // unarmed when it is turned on.
      if (
        !setting ||
        (await readArms(workspaceId)).some(
          (arm) =>
            arm.targetId === targetId &&
            // An arm for an earlier merge of this worktree is replaced.
            (arm.mergedHead === undefined || arm.mergedHead === mergedHead),
        )
      ) {
        try {
          await recordHandledMerge(stored, merge, { workspaceId, targetId });
        } catch (error) {
          if (error instanceof HandledMergeLimitError)
            return refuse('handled merge record limit reached', error);
          throw error;
        }
        return false;
      }
      const reason =
        (await unavailableReason(candidate)) ??
        (await recurringAutomation(candidate));
      if (reason) return refuse(reason);
      // A refused or unknown check records nothing either, so the next
      // refresh asks again.
      const check = await archiveOnMergeCheck(candidate, mergedHead);
      if (check.kind !== 'applies') return refuse(check.reason, check.error);
      // Delete keeps a restorable archive for the retention window; a locked
      // archive stays a person's choice (CAN-10677).
      const arm = await buildArm(
        { workspaceId, targetId, mode: 'delete' },
        candidate,
        undefined,
      );
      // One daemon mutation installs the arm and then records the merge, so
      // a recorded merge always has its arm on disk. A lost reply is repeated
      // with the same merge key (idempotent) rather than read back; a failure
      // that remains leaves the merge unrecorded, so the next refresh repeats
      // it, and a later explicit disarm is never undone by a retry.
      let recorded: { readonly armed: boolean };
      try {
        recorded = await recordHandledMerge(stored, merge, {
          workspaceId,
          targetId,
          arm: { ...arm, mergedHead },
        });
      } catch (error) {
        if (error instanceof HandledMergeLimitError)
          return refuse('handled merge record limit reached', error);
        noteUncertainMutation(workspaceId, undefined, error);
        throw error;
      }
      // A chat's own arm that appeared meanwhile is kept by the daemon.
      if (!recorded.armed) return false;
      const key = keyOf(workspaceId, targetId);
      idleSince.delete(key);
      armedKeys.add(key);
      await broadcastCommittedWorkspace(workspaceId);
      loggedMergeRefusals.delete(merge);
      requestEvaluation?.();
      return true;
    }),
  );
}

/**
 * The branch question this arm will stop at, read now so the arming agent
 * learns it at once. Best effort: a Git read that fails leaves it to removal.
 */
async function branchQuestionPreview(
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm,
  candidate: AutoArchiveCandidate,
): Promise<string | undefined> {
  if (
    arm.unmergedLocalBranchDelete !== 'ask' ||
    arm.branchAnswer !== undefined ||
    (candidate.surface !== 'single-repo' && candidate.surface !== 'multi-repo')
  )
    return undefined;
  try {
    const branch = await branchPolicy(
      arm,
      await readAutoArchiveBranches(
        workspaceId,
        arm.targetId,
        candidate.surface,
        candidate.worktree,
      ),
    );
    return branch.kind === 'ask'
      ? unmergedBranchText(branch.unmerged)
      : undefined;
  } catch {
    return undefined;
  }
}

/** What arming an already idle target did at once. */
type RemovalOnArm =
  /** Removed; nothing stays armed. */
  | { kind: 'removed'; message: string }
  /** Not removed and not armed: the target is gone or removal failed. */
  | { kind: 'ended'; message: string }
  /** Refused before removal, for a reason a retry repeats; arms unchanged. */
  | { kind: 'refused'; message: string }
  /** Stays armed as `arm`; `note` says what it waits for. */
  | { kind: 'armed'; arm: WorkEntryAutoDeleteArm; note?: string };

/**
 * Arming a target that is idle right now removes it at once, through the
 * same attempt the sweeper makes after its settle window, so the arming agent
 * learns the outcome in the tool result instead of from a later report. Busy,
 * recovery and branch-question outcomes keep the arm; a branch question is
 * stored as awaiting the user's answer, which the result names. An unmerged
 * branch under `unmergedLocalBranchDelete: "error"` is refused instead.
 */
async function removeIdleTargetOnArm(
  workspaceId: string,
  candidate: AutoArchiveCandidate,
  arm: WorkEntryAutoDeleteArm,
  signal: AbortSignal | undefined,
): Promise<RemovalOnArm & { removalStarted: boolean }> {
  const removal = { started: false };
  const result = await attemptRemovalOnArm(
    workspaceId,
    candidate,
    arm,
    removal,
    signal,
  );
  // A cancelled call stores nothing and removes nothing, whatever the attempt
  // found. The caller writes its result with no await after this check. Only
  // a removal already started runs on and reports, like a sidebar Archive.
  if (!removal.started) signal?.throwIfAborted();
  return { ...result, removalStarted: removal.started };
}

async function attemptRemovalOnArm(
  workspaceId: string,
  candidate: AutoArchiveCandidate,
  arm: WorkEntryAutoDeleteArm,
  removal: { started: boolean },
  signal: AbortSignal | undefined,
): Promise<RemovalOnArm> {
  const key = keyOf(workspaceId, arm.targetId);
  if (await botArmRefused(workspaceId, key)) return { kind: 'armed', arm };
  try {
    return await withWorkspaceTargetAutoArchiveLease(
      workspaceId,
      arm.targetId,
      async (): Promise<RemovalOnArm> => {
        const currentLookup = await lookupCandidate(
          workspaceId,
          arm.targetId,
          arm.identity,
        );
        if (
          currentLookup.status === 'degraded' ||
          (currentLookup.status === 'found' &&
            !currentLookup.authoritative &&
            !sameIdentity(currentLookup.candidate, arm))
        )
          return {
            kind: 'armed',
            arm,
            note: 'Workspace sidebar state is temporarily degraded; auto-delete will retry.',
          };
        if (
          currentLookup.status === 'absent' ||
          !sameIdentity(currentLookup.candidate, arm)
        )
          return { kind: 'ended', message: 'the work entry no longer exists' };
        const current = currentLookup.candidate;
        const attempt = await attemptRemoval(
          current,
          arm,
          () => true,
          () => {
            removal.started = true;
          },
          signal,
        );
        if (attempt.kind === 'busy')
          return {
            kind: 'armed',
            arm,
            note: attempt.waiting
              ? `Waiting for: ${attempt.reason}.`
              : `It is not removable yet: ${attempt.reason}.`,
          };
        if (attempt.kind === 'obsolete')
          return { kind: 'ended', message: 'there is nothing left to remove' };
        if (attempt.kind === 'branch-question')
          return {
            kind: 'armed',
            arm: {
              ...arm,
              state: 'awaiting-branch-confirmation',
              unmergedBranches: [
                ...new Set(
                  attempt.unmerged.map(({ branchName }) => branchName),
                ),
              ],
              branchAnswer: undefined,
              confirmationId: randomUUID(),
              branchConfirmation: attempt.unmerged,
            },
            note: `It is idle but now waits for the user to answer in the sidebar: ${unmergedBranchText(attempt.unmerged)}. To decide without them, call again with unmergedLocalBranchDelete: "keep" to keep the local branch or "force" to delete it.`,
          };
        const outcome = attempt.outcome;
        if (outcome.status === 'attention')
          return {
            kind: 'armed',
            arm,
            note: formatWorktreeRecoveryReason(outcome.recovery),
          };
        if (outcome.status === 'obsolete')
          return {
            kind: 'armed',
            arm,
            note: 'It changed while it was being removed and will be checked again.',
          };
        emitAutoArchiveNotification({
          ...notificationCandidate(current),
          trigger: 'agent',
          mode: arm.mode,
          status: 'success',
          warnings: outcome.warnings,
        });
        return {
          kind: 'removed',
          message:
            arm.mode === 'archive'
              ? `It was idle, so ${describe(current)} was archived now. It stays in Archived until the user deletes it.`
              : `It was idle, so ${describe(current)} was deleted now. It can be restored for the retention window.`,
        };
      },
    );
  } catch (error) {
    if (
      error instanceof WorkspaceTargetAutoArchiveExcludedError ||
      error instanceof LiveDelegationsError
    )
      return {
        kind: 'armed',
        arm,
        note: 'Work started in it while it was being checked.',
      };
    if (error instanceof AutoDeleteInspectionError) {
      logMainProcessWarn('Could not inspect Auto Delete recovery', error);
      return { kind: 'armed', arm };
    }
    // "error" stops removal by request, and every retry would stop the same
    // way, so it is a refusal rather than an arm kept for the sweeper.
    if (error instanceof UnmergedBranchRefusedError && !removal.started)
      return { kind: 'refused', message: `${error.message}.` };
    // Before any await: the account fence dates the failure by occurredAt.
    const appError = autoArchiveAppError(error);
    const teardownFailed =
      error instanceof Error && error.name === 'AutoArchiveTeardownFailedError';
    const text = `${autoArchiveFailureMessage(error)}${
      appError ? ` (${appError.code})` : ''
    }. ${
      removal.started && !teardownFailed
        ? 'Removal did not complete. Inspect the worktree and its recovery state before retrying.'
        : 'Nothing was changed.'
    }${teardownFailed && arm.teardown === 'error' ? ' Use teardown: "force" to continue without a failing teardown script.' : ''}`;
    // Any other failure before removal started changed nothing, so it ends
    // no arm: the arm stays for the sweeper.
    if (!removal.started)
      return {
        kind: 'armed',
        arm,
        note: `It could not be removed now: ${text}`,
      };
    emitAutoArchiveNotification({
      ...notificationCandidate(candidate),
      trigger: 'agent',
      mode: arm.mode,
      status: 'failure',
      error: text,
      appError,
    });
    return { kind: 'ended', message: text };
  }
}

export async function listWorkEntryAutoDeleteSnapshots(): Promise<
  WorkEntryAutoDeleteWorkspaceSnapshot[]
> {
  return withArmWriter(async () => {
    const sidebarSnapshot = await readAllSidebarItemsSnapshot({
      persistRemovalCleanup: false,
    });
    const ids = new Set<string>([
      ...sidebarSnapshot.indexedWorkspaceIds,
      ...sidebarSnapshot.file.items.map((item) => item.id),
    ]);
    // Default Bot only: the only Bot until the Bot registry lists the rest.
    ids.add(APP_ADVISOR_PROJECT_ID);
    const workspaceIds = [...ids];
    const attention = await readAttention(workspaceIds);
    const snapshots: WorkEntryAutoDeleteWorkspaceSnapshot[] =
      new Array<WorkEntryAutoDeleteWorkspaceSnapshot>(workspaceIds.length);
    let nextIndex = 0;
    let hasError = false;
    let firstError: unknown;
    const workerCount = Math.min(
      SNAPSHOT_LIST_CONCURRENCY,
      workspaceIds.length,
    );
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < workspaceIds.length) {
          const index = nextIndex;
          nextIndex += 1;
          const id = workspaceIds[index];
          if (!id) continue;
          try {
            snapshots[index] = await snapshot(
              id,
              attention.filter((row) => row.workspaceId === id),
              sidebarSnapshot,
            );
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
            }
          }
        }
      }),
    );
    if (hasError) throw firstError;
    return snapshots;
  });
}

/** False when no arm was left to remove, such as after a removal finished. */
export async function disarmWorkEntryAutoDeleteByUser(
  request: WorkEntryAutoDeleteDisarmRequest,
): Promise<boolean> {
  return withArmWriter(async () => {
    validateTarget(request);
    await readArms(request.workspaceId);
    let disarmed: boolean;
    let previousArm: WorkEntryAutoDeleteArm | null;
    try {
      ({ disarmed, previousArm } = await disarmStoredArm(
        request.workspaceId,
        request.targetId,
      ));
    } catch (error) {
      noteUncertainMutation(request.workspaceId, undefined, error);
      throw error;
    }
    if (!disarmed) return false;
    const key = keyOf(request.workspaceId, request.targetId);
    idleSince.delete(key);
    armedKeys.delete(key);
    await broadcastCommittedWorkspace(request.workspaceId);
    if (previousArm) {
      const targetLabel = await describeDisarmedTarget(
        request.workspaceId,
        request.targetId,
      );
      await report(
        request.workspaceId,
        previousArm,
        `The user turned off auto-delete for ${targetLabel}.`,
      );
    }
    return true;
  });
}

export async function resolveWorkEntryAutoDeleteBranch(
  request: WorkEntryAutoDeleteResolveBranchRequest,
): Promise<void> {
  validateTarget(request);
  if (
    request.answer !== 'disarm' &&
    request.answer !== 'delete-branch' &&
    request.answer !== 'keep-branch'
  )
    throw new Error('Invalid branch answer');
  const answer = request.answer;
  await withArmWriter(async () => {
    await readArms(request.workspaceId);
    let result: Awaited<ReturnType<typeof resolveStoredArmBranch>>;
    try {
      result = await resolveStoredArmBranch({
        workspaceId: request.workspaceId,
        targetId: request.targetId,
        answer,
        ...(request.confirmationId !== undefined
          ? { confirmationId: request.confirmationId }
          : {}),
      });
    } catch (error) {
      noteUncertainMutation(request.workspaceId, undefined, error);
      throw error;
    }
    if (result.status === 'noop') return;
    const key = keyOf(request.workspaceId, request.targetId);
    idleSince.delete(key);
    if (result.status === 'disarmed') {
      armedKeys.delete(key);
      const targetLabel = await describeDisarmedTarget(
        request.workspaceId,
        request.targetId,
      );
      await broadcastCommittedWorkspace(request.workspaceId);
      if (result.previousArm)
        await report(
          request.workspaceId,
          result.previousArm,
          `The user turned off auto-delete for ${targetLabel}.`,
        );
      return;
    }
    if (result.status === 'confirmation-changed') {
      if (result.legacyReset) {
        armedKeys.add(key);
        await broadcastCommittedWorkspace(request.workspaceId);
        requestEvaluation?.();
      }
      throw new Error('The branch confirmation changed. Review it again.');
    }
    armedKeys.add(key);
    await broadcastCommittedWorkspace(request.workspaceId);
    requestEvaluation?.();
  });
}

async function branchPolicy(
  arm: WorkEntryAutoDeleteArm,
  branches: Awaited<ReturnType<typeof readAutoArchiveBranches>>,
): Promise<
  | WorkspaceTargetRemovalPolicy['branch']
  | { kind: 'ask'; unmerged: { repoId: string; branchName: string }[] }
> {
  if (
    branches.length === 0 ||
    branches.some(({ branchName }) => branchName === undefined) ||
    !(await readAuthoritativePreferences()).deleteBranchOnArchive ||
    arm.branchAnswer === 'keep-branch'
  )
    return { kind: 'keep' };
  const unmerged: { repoId: string; branchName: string }[] = [];
  for (const repo of branches) {
    if (repo.branchName == null) continue;
    const referenceRepo = await resolveWorkspaceReferenceRepoPath(
      repo.referenceRepoPath,
    );
    const state = await readLocalBranchMergeState(
      referenceRepo,
      repo.branchName,
    );
    if (state.exists && !state.merged)
      unmerged.push({ repoId: repo.repoId, branchName: repo.branchName });
  }
  if (!unmerged.length) return { kind: 'preference' };
  if (
    arm.unmergedLocalBranchDelete === 'force' &&
    arm.forceBranchPins &&
    autoArchiveBranchesMatch(arm.forceBranchPins, branches)
  )
    return { kind: 'confirmed', forceBranches: unmerged };
  if (
    arm.branchAnswer === 'delete-branch' &&
    arm.branchConfirmation &&
    autoArchiveBranchesMatch(arm.branchConfirmation, unmerged)
  )
    return { kind: 'confirmed', forceBranches: unmerged };
  if (arm.unmergedLocalBranchDelete === 'error')
    throw new UnmergedBranchRefusedError(unmerged);
  return { kind: 'ask', unmerged };
}

/**
 * `unmergedLocalBranchDelete: "error"` stopping removal at an unmerged local
 * branch. It repeats on every retry until the branch or the option changes.
 */
class UnmergedBranchRefusedError extends Error {
  constructor(unmerged: { branchName: string }[]) {
    super(
      `branch ${unmerged.map(({ branchName }) => `“${branchName}”`).join(', ')} is not fully merged and unmergedLocalBranchDelete is error`,
    );
    this.name = 'UnmergedBranchRefusedError';
  }
}

/**
 * A custom Bot's arms file and work entries sit in its folder (CAN-7448).
 * Before the sweeper evaluates or publishes its arm, the Bot storage guard
 * must pass. A refusal (the Bot is gone, Labs is off or its folder holds a
 * link) keeps the arm as stored, restarts its settle window and skips it
 * until the guard passes again, without holding up any other arm. Every
 * other workspace returns false at once.
 */
function isDaemonTransportGuardError(error: unknown): boolean {
  const payload =
    error instanceof CanopyOperationError || error instanceof CanopyClientError
      ? error.payload
      : undefined;
  if (!payload) return false;
  return (
    payload.code !==
    CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.botStorageUnavailable
  );
}

async function botArmRefused(
  workspaceId: string,
  key: string,
): Promise<boolean> {
  if (!isCustomBotProject(workspaceId)) return false;
  try {
    await guardArmsFile(workspaceId);
    refusedBotKeys.delete(key);
    return false;
  } catch (error) {
    // Only treat an actual Bot storage refusal as a refused Bot; daemon
    // outages or lease failures propagate to the workspace backoff path.
    if (isDaemonTransportGuardError(error)) throw error;
    idleSince.delete(key);
    if (!refusedBotKeys.has(key)) {
      refusedBotKeys.add(key);
      logMainProcessWarn(
        'Auto-delete skipped a Bot whose folder is unavailable',
        error,
      );
    }
    return true;
  }
}

/**
 * The tool call that arms this target again from the arming chat. A chat
 * outside the target armed it by name; SetWorkEntryAutoDelete there would arm
 * that chat's own work entry instead.
 */
function retryCall(workspaceId: string, arm: WorkEntryAutoDeleteArm): string {
  return arm.armedBy?.projectId === undefined
    ? 'SetWorkEntryAutoDelete'
    : `SetProjectWorkEntryAutoDelete with projectId “${workspaceId}” and worktreeId “${arm.targetId}”`;
}

function unmergedBranchText(
  unmerged: readonly { branchName: string }[],
): string {
  const names = [...new Set(unmerged.map(({ branchName }) => branchName))];
  return `local branch ${names.map((name) => `“${name}”`).join(', ')} ${names.length === 1 ? 'is' : 'are'} not fully merged, and Delete fully merged branches on archive is on`;
}

/** The unreadable Delete on merge check last logged for each target's arm. */
const loggedUnknownMergeChecks = new Map<string, string>();

type RemovalAttempt =
  /** Not idle (`waiting`) or not removable right now; nothing changed. */
  | { kind: 'busy'; reason: string; waiting: boolean }
  /** Its recovery record says there is nothing left to remove. */
  | { kind: 'obsolete' }
  | {
      kind: 'branch-question';
      unmerged: { repoId: string; branchName: string }[];
    }
  /** An earlier removal needs recovery first; nothing was started. */
  | { kind: 'recovery'; outcome: WorkspaceTargetRemovalOutcome }
  | { kind: 'removal'; outcome: WorkspaceTargetRemovalOutcome };

/**
 * One removal attempt on a target admitted under its auto-archive lease, with
 * the identity already matched: the busy, repair, recovery and branch checks,
 * then the shared removal the sidebar's Archive and Delete use. The arm
 * sweeper and the direct agent action both come through here, so they refuse
 * alike. A recurring automation throws.
 */
async function attemptRemoval(
  current: AutoArchiveCandidate,
  arm: WorkEntryAutoDeleteArm,
  stillIdle: () => boolean,
  onRemovalStart: () => void,
  signal?: AbortSignal,
): Promise<RemovalAttempt> {
  const recurring = await recurringAutomation(current);
  if (recurring) throw new Error(recurring);
  const unavailable = await unavailableReason(current, true);
  if (unavailable) return { kind: 'busy', reason: unavailable, waiting: false };
  const waiting = await waitingFor(current);
  if (waiting) return { kind: 'busy', reason: waiting, waiting: true };
  let confirmedBranches:
    | Awaited<ReturnType<typeof readAutoArchiveBranches>>
    | undefined;
  // A removal that already started has no checkout left to check.
  let resumesRemoval = current.recoveryOnly === true;
  if (current.surface === 'single-repo' || current.surface === 'multi-repo') {
    const { recovery, obsolete, recoveringQuarantine } =
      await inspectAutoDeleteRecovery(current, arm.mode);
    if (obsolete) return { kind: 'obsolete' };
    resumesRemoval ||=
      recoveringQuarantine || recovery?.actions.finishArchive.eligible === true;
    if (
      recovery &&
      ((!recovery.actions.retry.eligible &&
        !recovery.actions.finishArchive.eligible) ||
        (current.recoveryOnly && !recovery.actions.finishArchive.eligible))
    )
      return {
        kind: 'recovery',
        outcome: await recordCurrentAutoDeleteAttention(current, arm.mode),
      };
    if (!recoveringQuarantine && !recovery?.actions.finishArchive.eligible)
      confirmedBranches = await readAutoArchiveBranches(
        current.workspaceId,
        arm.targetId,
        current.surface,
        current.worktree,
      );
  }
  const key = keyOf(current.workspaceId, arm.targetId);
  // Validated again at removal, before any branch question: the setting, HEAD
  // or the tree may have changed. Only a known answer changes the arm; one
  // that can't be read keeps it for the next tick, logged once (CAN-10420).
  if (arm.mergedHead !== undefined && !resumesRemoval) {
    const check = await archiveOnMergeCheck(current, arm.mergedHead);
    if (check.kind === 'unknown') {
      const logged = `${arm.mergedHead}\0${check.reason}`;
      if (loggedUnknownMergeChecks.get(key) !== logged) {
        loggedUnknownMergeChecks.set(key, logged);
        logMainProcessWarn(
          `Auto-delete kept ${describe(current)} armed and will check again: ${check.reason}`,
          check.error,
        );
      }
      return { kind: 'busy', reason: check.reason, waiting: false };
    }
    loggedUnknownMergeChecks.delete(key);
    if (check.kind === 'refused') return { kind: 'obsolete' };
  }
  const branch = await branchPolicy(arm, confirmedBranches ?? []);
  if (branch.kind === 'ask')
    return { kind: 'branch-question', unmerged: branch.unmerged };
  // Git reads can await long enough for a new activity admission.
  const late = stillIdle() ? await waitingFor(current) : 'new activity';
  if (late) return { kind: 'busy', reason: late, waiting: true };
  // The row leaves the sidebar early in removal; let a host showing the item
  // navigate away now instead of at completion. Its snapshot is read first so
  // nothing awaits between the cancel check and the removal.
  removingKeys.set(key, arm.mode);
  try {
    const removing = await snapshot(current.workspaceId);
    // A cancelled call stops here, before removal; it published nothing.
    signal?.throwIfAborted();
    onRemovalStart();
    sendToAllWindows(IPC_CHANNELS.workEntryAutoDeleteChanged, removing);
    return {
      kind: 'removal',
      outcome: await removeWorkspaceTarget(
        current,
        { mode: arm.mode, teardown: arm.teardown, branch, confirmedBranches },
        'agent',
      ),
    };
  } finally {
    removingKeys.delete(key);
  }
}

async function evaluate(
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm,
): Promise<void> {
  const key = keyOf(workspaceId, arm.targetId);
  let candidate: AutoArchiveCandidate | undefined;
  let removalStarted = false;
  try {
    const lookup = await lookupCandidate(
      workspaceId,
      arm.targetId,
      arm.identity,
    );
    if (
      lookup.status === 'degraded' ||
      (lookup.status === 'found' &&
        !lookup.authoritative &&
        !sameIdentity(lookup.candidate, arm))
    )
      throw new DegradedSidebarReadError(workspaceId);
    if (lookup.status === 'absent' || !sameIdentity(lookup.candidate, arm)) {
      await replaceArm(workspaceId, undefined, arm.targetId);
      return;
    }
    candidate = lookup.candidate;
    const recurring = await recurringAutomation(candidate);
    if (recurring) throw new Error(recurring);
    if (arm.state !== 'armed') return;
    if (
      (await unavailableReason(candidate, true)) ||
      (await waitingFor(candidate))
    ) {
      idleSince.delete(key);
      return;
    }
    const since = idleSince.get(key);
    if (since === undefined) {
      idleSince.set(key, Date.now());
      return;
    }
    if (Date.now() - since < WORK_ENTRY_AUTO_DELETE_SETTLE_MS) return;
    await withWorkspaceTargetAutoArchiveLease(
      workspaceId,
      arm.targetId,
      async () => {
        const currentLookup = await lookupCandidate(
          workspaceId,
          arm.targetId,
          arm.identity,
        );
        if (
          currentLookup.status === 'degraded' ||
          (currentLookup.status === 'found' &&
            !currentLookup.authoritative &&
            !sameIdentity(currentLookup.candidate, arm))
        )
          throw new DegradedSidebarReadError(workspaceId);
        const current =
          currentLookup.status === 'found'
            ? currentLookup.candidate
            : undefined;
        if (!current || !sameIdentity(current, arm))
          throw new WorkspaceTargetAutoArchiveExcludedError(
            'The target identity changed',
          );
        const attempt = await attemptRemoval(
          current,
          arm,
          () => idleSince.get(key) === since,
          () => {
            removalStarted = true;
          },
        );
        if (attempt.kind === 'busy') {
          idleSince.delete(key);
          return;
        }
        if (attempt.kind === 'obsolete') {
          await replaceArm(workspaceId, undefined, arm.targetId);
          return;
        }
        if (attempt.kind === 'branch-question') {
          await replaceArm(
            workspaceId,
            {
              ...arm,
              state: 'awaiting-branch-confirmation',
              unmergedBranches: [
                ...new Set(
                  attempt.unmerged.map(({ branchName }) => branchName),
                ),
              ],
              branchAnswer: undefined,
              confirmationId: randomUUID(),
              branchConfirmation: attempt.unmerged,
            },
            arm.targetId,
          );
          // An agent that armed it would otherwise read "armed" as done.
          await report(
            workspaceId,
            arm,
            `Auto-${arm.mode} for ${describe(current)} is waiting for the user: ${unmergedBranchText(attempt.unmerged)}. The user answers in the sidebar row. To decide without them, call ${retryCall(workspaceId, arm)} again with unmergedLocalBranchDelete: "keep" to keep the local branch or "force" to delete it.`,
          );
          return;
        }
        if (attempt.kind === 'recovery') {
          idleSince.delete(key);
          if (attempt.outcome.status === 'attention' && attempt.outcome.fresh)
            await report(
              workspaceId,
              arm,
              formatWorktreeRecoveryReason(attempt.outcome.recovery),
            );
          return;
        }
        const result = attempt.outcome;
        if (result.status === 'attention') {
          idleSince.delete(key);
          // Keep the arm and its initiating chat; attention is not completion.
          if (result.fresh)
            await report(
              workspaceId,
              arm,
              formatWorktreeRecoveryReason(result.recovery),
            );
          return;
        }
        // Keep an obsolete attempt quiet. The next authoritative projection prunes
        // absent/replaced targets; a live target retains its user's arm.
        if (result.status === 'obsolete') {
          idleSince.delete(key);
          return;
        }
        const success: { status: 'success'; warnings?: string[] } = result;
        await replaceArm(workspaceId, undefined, arm.targetId);
        emitAutoArchiveNotification({
          ...notificationCandidate(current),
          trigger: 'agent',
          mode: arm.mode,
          status: 'success',
          warnings: success.warnings,
        });
      },
    );
  } catch (error) {
    idleSince.delete(key);
    if (
      error instanceof DegradedSidebarReadError ||
      error instanceof ArmPersistenceError
    ) {
      throw error;
    }
    if (error instanceof AutoDeleteInspectionError) {
      logMainProcessWarn('Could not inspect Auto Delete recovery', error);
      idleSince.set(key, Date.now());
      return;
    }
    if (
      error instanceof WorkspaceTargetAutoArchiveExcludedError ||
      error instanceof LiveDelegationsError
    ) {
      // Transient: restart the settle window so the retry comes in seconds,
      // not at the next minute tick.
      idleSince.set(key, Date.now());
      return;
    }
    // Before any await: the account fence dates the failure by occurredAt.
    const appError = autoArchiveAppError(error);
    await replaceArm(workspaceId, undefined, arm.targetId);
    const detail = autoArchiveFailureMessage(error);
    const teardownFailed =
      error instanceof Error && error.name === 'AutoArchiveTeardownFailedError';
    const recovery =
      removalStarted && !teardownFailed
        ? 'Removal did not complete. Inspect the worktree and its recovery state before retrying.'
        : 'Nothing was changed.';
    const retry = retryCall(workspaceId, arm);
    const text = `Auto-delete for ${candidate ? describe(candidate) : `work entry “${arm.targetId}”`} did not run: ${detail}. ${recovery} Auto-delete is now off. Fix the problem and call ${retry} again${teardownFailed && arm.teardown === 'error' ? ', or use teardown: "force" to continue without a failing teardown script' : ''}.`;
    await report(workspaceId, arm, text);
    if (candidate)
      emitAutoArchiveNotification({
        ...notificationCandidate(candidate),
        trigger: 'agent',
        mode: arm.mode,
        status: 'failure',
        error: text,
        appError,
      });
  }
}

function notificationCandidate(
  candidate: AutoArchiveCandidate,
): Pick<
  AutoArchiveCandidate,
  | 'workspaceId'
  | 'workspaceName'
  | 'targetId'
  | 'targetName'
  | 'surface'
  | 'inactivityDays'
> {
  const {
    workspaceId,
    workspaceName,
    targetId,
    targetName,
    surface,
    inactivityDays,
  } = candidate;
  return {
    workspaceId,
    workspaceName,
    targetId,
    targetName,
    surface,
    inactivityDays,
  };
}

export function startWorkEntryAutoDeleteScheduler(): {
  stop: () => Promise<void>;
} {
  let stopped = false;
  let pending = false;
  let cutoffLoaded = false;
  let initialDiscoveryComplete = false;
  let hadDiscoveryFailure = false;
  const loadedWorkspaces = new Set<string>();
  const readBackoff = new Map<
    string,
    { nextRetryAt: number; delayMs: number }
  >();
  let running: Promise<void> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let previousActive = new Set<string>();
  const recordBackoff = (bucket: string): void => {
    const previousDelay = readBackoff.get(bucket)?.delayMs ?? 0;
    const delayMs =
      previousDelay === 0
        ? READ_FAILURE_BACKOFF_INITIAL_MS
        : Math.min(previousDelay * 2, READ_FAILURE_BACKOFF_MAX_MS);
    readBackoff.set(bucket, {
      nextRetryAt: Date.now() + delayMs,
      delayMs,
    });
  };
  const scheduleNextTimer = (): void => {
    if (stopped) return;
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
    const now = Date.now();
    const armedWorkspaces = new Set(
      [...armedKeys]
        .map((key) => key.split('\0')[0])
        .filter((id): id is string => Boolean(id)),
    );
    for (const bucket of [...readBackoff.keys()]) {
      if (bucket === DISCOVERY_BACKOFF_KEY) {
        if (initialDiscoveryComplete && cutoffLoaded)
          readBackoff.delete(bucket);
        continue;
      }
      if (
        !armedWorkspaces.has(bucket) &&
        !pendingBroadcastWorkspaces.has(bucket)
      )
        readBackoff.delete(bucket);
    }
    const delays: number[] = [];
    for (const [key, since] of idleSince) {
      const [workspaceId] = key.split('\0');
      const backoff = workspaceId ? readBackoff.get(workspaceId) : undefined;
      if (backoff && backoff.nextRetryAt > now) {
        delays.push(Math.max(1, backoff.nextRetryAt - now));
        continue;
      }
      delays.push(
        Math.max(1, WORK_ENTRY_AUTO_DELETE_SETTLE_MS - (now - since)),
      );
    }
    for (const { nextRetryAt } of readBackoff.values()) {
      delays.push(Math.max(1, nextRetryAt - now));
    }
    if (delays.length) {
      settleTimer = setTimeout(run, Math.min(...delays));
      settleTimer.unref?.();
    }
  };
  // Events and requestEvaluation call this from their callers' async context.
  // Evaluation admits its own writes and must not inherit a caller's storage
  // admission, which retires once that caller settles (CAN-7480).
  const run = (): void =>
    outsideStorageAdmission(() => {
      if (stopped) return;
      pending = true;
      if (running) return;
      running = withArmWriter(async () => {
        while (pending && !stopped) {
          pending = false;
          const recoveredWorkspaces = new Set<string>();
          if (!cutoffLoaded || !initialDiscoveryComplete) {
            const discoveryBackoff = readBackoff.get(DISCOVERY_BACKOFF_KEY);
            if (
              !discoveryBackoff ||
              Date.now() >= discoveryBackoff.nextRetryAt
            ) {
              if (!cutoffLoaded) {
                // The "Archive on merge" cutoff: only merges from the first run of
                // this build on are armed, not every merge made before it.
                try {
                  await archiveOnMergeCutoff();
                  cutoffLoaded = true;
                } catch (error) {
                  logMainProcessWarn(
                    'Could not set the Archive on merge cutoff',
                    error,
                  );
                }
              }
              if (!initialDiscoveryComplete) {
                try {
                  const sidebarSnapshot = await readAllSidebarItemsSnapshot({
                    persistRemovalCleanup: false,
                  });
                  const projectedIds = new Set(
                    sidebarSnapshot.file.items.map((item) => item.id),
                  );
                  const candidateIds = new Set<string>([
                    ...sidebarSnapshot.indexedWorkspaceIds,
                    ...projectedIds,
                    // Default Bot only: the only Bot until the Bot registry lists the rest.
                    APP_ADVISOR_PROJECT_ID,
                  ]);
                  const snapshotAuthoritative =
                    isAuthoritativeWorkspaceRead(
                      sidebarSnapshot.indexAuthority,
                    ) &&
                    isAuthoritativeWorkspaceRead(sidebarSnapshot.authority) &&
                    !sidebarSnapshot.file.stale &&
                    (sidebarSnapshot.file.warnings?.length ?? 0) === 0;
                  let anyIncomplete = !snapshotAuthoritative;
                  for (const id of candidateIds) {
                    if (loadedWorkspaces.has(id)) continue;
                    if (id !== APP_ADVISOR_PROJECT_ID) {
                      const reads = sidebarSnapshot.workspaceReads.get(id);
                      const workspaceReady =
                        !sidebarSnapshot.file.stale &&
                        projectedIds.has(id) &&
                        (!reads?.manifest ||
                          isAuthoritativeWorkspaceRead(reads.manifest)) &&
                        (!reads?.worktrees ||
                          isAuthoritativeWorkspaceRead(reads.worktrees));
                      if (!workspaceReady) {
                        anyIncomplete = true;
                        hadDiscoveryFailure = true;
                        continue;
                      }
                    }
                    try {
                      const arms = await readArms(id);
                      for (const arm of arms)
                        armedKeys.add(keyOf(id, arm.targetId));
                      loadedWorkspaces.add(id);
                      if (hadDiscoveryFailure || arms.length > 0)
                        recoveredWorkspaces.add(id);
                    } catch (error) {
                      anyIncomplete = true;
                      hadDiscoveryFailure = true;
                      logMainProcessWarn(
                        'Could not load work entry auto-delete arms',
                        error,
                      );
                    }
                  }
                  if (!anyIncomplete) initialDiscoveryComplete = true;
                  else hadDiscoveryFailure = true;
                } catch (error) {
                  hadDiscoveryFailure = true;
                  logMainProcessWarn(
                    'Could not enumerate workspaces for work entry auto-delete discovery',
                    error,
                  );
                }
              }
              if (cutoffLoaded && initialDiscoveryComplete)
                readBackoff.delete(DISCOVERY_BACKOFF_KEY);
              else recordBackoff(DISCOVERY_BACKOFF_KEY);
            }
          }
          const refused = new Set<string>();
          const failedReads = new Set<string>();
          for (const key of [...armedKeys]) {
            const [workspaceId, targetId] = key.split('\0');
            if (!workspaceId || !targetId) continue;
            if (failedReads.has(workspaceId)) continue;
            const backoff = readBackoff.get(workspaceId);
            if (backoff && Date.now() < backoff.nextRetryAt) continue;
            let botRefused: boolean;
            try {
              botRefused = await botArmRefused(workspaceId, key);
            } catch (error) {
              failedReads.add(workspaceId);
              recordBackoff(workspaceId);
              logMainProcessWarn(
                'Could not check Bot storage for work entry auto-delete arms',
                error,
              );
              continue;
            }
            if (botRefused) {
              refused.add(workspaceId);
              readBackoff.delete(workspaceId);
              continue;
            }
            let arms: WorkEntryAutoDeleteArm[];
            try {
              arms = await readArms(workspaceId);
            } catch (error) {
              failedReads.add(workspaceId);
              recordBackoff(workspaceId);
              logMainProcessWarn(
                'Could not read work entry auto-delete arms',
                error,
              );
              continue;
            }
            const arm = arms.find((row) => row.targetId === targetId);
            if (arm) {
              try {
                await evaluate(workspaceId, arm);
              } catch (error) {
                failedReads.add(workspaceId);
                recordBackoff(workspaceId);
                logMainProcessWarn('Auto-delete evaluation failed', error);
              }
            } else {
              armedKeys.delete(key);
              idleSince.delete(key);
              pendingBroadcastWorkspaces.add(workspaceId);
            }
          }
          for (const workspaceId of new Set([
            ...[...armedKeys]
              .map((key) => key.split('\0')[0])
              .filter((id): id is string => Boolean(id)),
            ...recoveredWorkspaces,
            ...pendingBroadcastWorkspaces,
          ])) {
            if (refused.has(workspaceId)) continue;
            if (failedReads.has(workspaceId)) {
              if (
                recoveredWorkspaces.has(workspaceId) ||
                pendingBroadcastWorkspaces.has(workspaceId)
              )
                pendingBroadcastWorkspaces.add(workspaceId);
              continue;
            }
            const backoff = readBackoff.get(workspaceId);
            if (backoff && Date.now() < backoff.nextRetryAt) continue;
            try {
              await broadcast(workspaceId);
              readBackoff.delete(workspaceId);
            } catch (error) {
              pendingBroadcastWorkspaces.add(workspaceId);
              recordBackoff(workspaceId);
              logMainProcessWarn(
                'Could not publish work entry auto-delete state',
                error,
              );
            }
          }
        }
      })
        .catch((error: unknown) =>
          logMainProcessWarn('Auto-delete evaluation failed', error),
        )
        .finally(() => {
          running = undefined;
          scheduleNextTimer();
        });
    });
  const scheduleRetryForWorkspace = (workspaceId: string): void => {
    if (stopped) return;
    recordBackoff(workspaceId);
    if (!running) scheduleNextTimer();
  };
  const activity = (): void => {
    // Session and terminal events are frequent; with nothing armed there is no
    // idle window to reset, so skip the active-target scan entirely.
    if (!armedKeys.size) {
      previousActive = new Set();
      return;
    }
    const active = collectActiveAutoArchiveTargetKeys();
    for (const key of new Set([...active, ...previousActive]))
      if (armedKeys.has(key)) idleSince.delete(key);
    previousActive = active;
    if (armedKeys.size) run();
  };
  const unsubscribers = [
    subscribeAutoDeleteAttention((workspaceId) => {
      void withArmWriter(() => broadcastCommittedWorkspace(workspaceId)).catch(
        (error: unknown) =>
          logMainProcessWarn('Could not publish Auto Delete attention', error),
      );
    }),
    subscribeAutoDeleteActivity((keys) => {
      let affected = false;
      for (const key of keys)
        if (armedKeys.has(key)) {
          idleSince.delete(key);
          affected = true;
        }
      if (affected) run();
    }),
    subscribeChatSessionActivity(activity),
    subscribeToActiveCountChange(activity),
    workerTerminal.addEventListener((event) => {
      if (shouldTouchAutoArchiveTargetsForTerminalEvent(event.type)) activity();
    }),
    subscribeTrackedScriptsChanged(activity),
    subscribeActiveHookRunsChanged(activity),
    subscribeDelegationActivity(activity),
    subscribeBackgroundWork(activity),
  ];
  requestEvaluation = run;
  schedulePendingBroadcastRetry = scheduleRetryForWorkspace;
  const tick = setInterval(run, 60_000);
  tick.unref?.();
  run();
  return {
    stop: async () => {
      stopped = true;
      if (requestEvaluation === run) requestEvaluation = undefined;
      if (schedulePendingBroadcastRetry === scheduleRetryForWorkspace)
        schedulePendingBroadcastRetry = undefined;
      clearInterval(tick);
      if (settleTimer) clearTimeout(settleTimer);
      unsubscribers.forEach((unsubscribe) => unsubscribe());
      await running;
      idleSince.clear();
      refusedBotKeys.clear();
      pendingBroadcastWorkspaces.clear();
      readBackoff.clear();
    },
  };
}
