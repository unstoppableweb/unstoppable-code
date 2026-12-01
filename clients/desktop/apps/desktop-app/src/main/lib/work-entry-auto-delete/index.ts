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
  type WorkEntryAutoDeleteTeardown,
  type WorkEntryAutoDeleteUnmergedBranch,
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
import { subscribeChatSessionActivity } from '../../agents/session-manager';
import {
  LiveDelegationsError,
  subscribeDelegationActivity,
} from '../../agents/delegation/activity';
import { subscribeBackgroundWork } from '../../agents/background-work';
import { subscribeToActiveCountChange } from '../../pipelines/pipeline-execution-registry';
import { workerTerminal } from '../../terminal/worker-terminal';
import { getAutomationsService } from '../../automations/service';
import {
  isSplitLocked,
  isSplitDestinationWorktreeClaimed,
} from '../../services/split-lock-service';
import { getChatStateService } from '../../services/chat-state-service';
import { getResumeQueue } from '../../services/resume-queue-host';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor';
import { outsideStorageAdmission } from '@canopy/execution-engine/node/lib/storage-admission';
import { createElectronExecutionRuntime } from '../../pipelines/execution-runtime';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import { readAllSidebarItems } from '../sidebar-items';
import { readWorkEntriesFile } from '../cowork-work-entries-file';
import { readPreferencesFile } from '../preferences-store';
import { readLocalBranchMergeState } from '../git';
import {
  autoArchiveBranchesMatch,
  readAutoArchiveBranches,
} from '../auto-archive-branches';
import { resolveWorkspaceReferenceRepoPath } from '../workspace-reference-repo';
import { validateId } from '../validation';
import { sendToAllWindows } from '../window-send';
import { subscribeTrackedScriptsChanged } from '../script-runner';
import { subscribeActiveHookRunsChanged } from '../hook-runner';
import { logMainProcessWarn } from '../main-process-logging';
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
  type WorkspaceTargetRemovalPolicy,
} from '../auto-archive';
import {
  withWorkspaceTargetAutoArchiveLease,
  WorkspaceTargetAutoArchiveExcludedError,
  isWorkspaceTargetRemovalPending,
} from '../workspace-target-exclusion';
import {
  guardArmsFile,
  readArms as readStoredArms,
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
  unmergedLocalBranchDelete?: WorkEntryAutoDeleteUnmergedBranch;
}
export interface WorkEntryAutoDeleteToolResult {
  ok: boolean;
  message: string;
}

const idleSince = new Map<string, number>();
const armedKeys = new Set<string>();
/** Targets whose removal is in progress; projected, never persisted. */
const removingKeys = new Set<string>();
let requestEvaluation: (() => void) | undefined;
/** Custom Bot arms the sweeper last skipped; logged once until they pass. */
const refusedBotKeys = new Set<string>();
const keyOf = (workspaceId: string, targetId: string): string =>
  `${workspaceId}\0${targetId}`;
/** Where the arming chat lives: its recorded scope, else the target. */
const armedByScope = (
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm,
): { projectId: string; worktreeId: string } => ({
  projectId: arm.armedBy.projectId ?? workspaceId,
  worktreeId: arm.armedBy.worktreeId ?? arm.targetId,
});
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

async function candidateFor(
  workspaceId: string,
  targetId: string,
  expectedIdentity?: WorkEntryAutoDeleteArm['identity'],
): Promise<AutoArchiveCandidate | undefined> {
  const item = (await readAllSidebarItems()).items.find(
    (item) => item.id === workspaceId,
  );
  if (isBotProjectId(workspaceId) || item?.type === 'cowork') {
    const entry = (await readWorkEntriesFile(workspaceId)).entries.find(
      (entry) => entry.id === targetId,
    );
    if (!entry) return undefined;
    return {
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
    };
  }
  if (!item) return undefined;
  const worktree = item.worktrees.find((row) =>
    isSavedReferenceOfWorktreeRow(row, targetId),
  );
  if (!worktree) {
    if (!expectedIdentity) return undefined;
    const [incident] = await readAttention([workspaceId], {
      worktreeId: targetId,
      createdAt: expectedIdentity.createdAt,
    });
    if (!incident || incident.kind !== 'worktree') return undefined;
    return {
      surface: item.type,
      workspaceId,
      workspaceName: item.name,
      targetId,
      targetName: incident.worktreeName,
      createdAt: incident.createdAt,
      inactivityDays: 0,
      recoveryOnly: true,
    };
  }
  return {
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
  };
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
    ? `the scheduled automation “${activity.name}” runs repeatedly in this ${candidate.worktree ? 'worktree' : 'work entry'}, so it would never be idle. Remove or retarget the automation first`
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
  for (const reason of await workspaceTargetBusyReasons(candidate))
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
): Promise<WorkEntryAutoDeleteWorkspaceSnapshot> {
  const targets: Record<string, WorkEntryAutoDeleteRowState> = {};
  const arms = await readArms(workspaceId);
  const retained: WorkEntryAutoDeleteArm[] = [];
  for (const arm of arms) {
    const candidate = await candidateFor(
      workspaceId,
      arm.targetId,
      arm.identity,
    );
    const key = keyOf(workspaceId, arm.targetId);
    if (!candidate || !sameIdentity(candidate, arm)) {
      armedKeys.delete(key);
      idleSince.delete(key);
      continue;
    }
    retained.push(arm);
    armedKeys.add(key);
    const state = await getChatStateService().getCompatibilityTabs(
      armedByScope(workspaceId, arm),
      { chatIds: [] },
    );
    const title = state.tabs.find(
      (tab) => tab.id === arm.armedBy.chatId,
    )?.title;
    targets[arm.targetId] = {
      mode: arm.mode,
      state: arm.state,
      ...(title ? { armedByChatTitle: title } : {}),
      waitingFor: await waitingFor(candidate),
      confirmationId: arm.confirmationId,
      ...(arm.unmergedBranches
        ? { unmergedBranches: arm.unmergedBranches }
        : {}),
      ...(removingKeys.has(key) ? { removing: true } : {}),
    };
  }
  if (retained.length !== arms.length) await writeArms(workspaceId, retained);
  return {
    workspaceId,
    targets,
    attention: attention ?? (await readAttention([workspaceId])),
  };
}

async function broadcast(workspaceId: string): Promise<void> {
  sendToAllWindows(
    IPC_CHANNELS.workEntryAutoDeleteChanged,
    await snapshot(workspaceId),
  );
}

/**
 * An arm saved before the UUID switch names its worktree by the old ID. Once
 * the same incarnation's row is listed, it is keyed by the row's UUID, so its
 * lookups, lease and removal all use the ID removal admits. Callers hold the
 * arm writer.
 */
async function readArms(
  workspaceId: string,
): Promise<WorkEntryAutoDeleteArm[]> {
  const arms = await readStoredArms(workspaceId);
  if (!arms.some((arm) => arm.targetKind === 'worktree')) return arms;
  const item = (await readAllSidebarItems()).items.find(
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
  await writeArms(workspaceId, next);
  return next;
}

async function replaceArm(
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm | undefined,
  targetId: string,
): Promise<void> {
  const arms = (await readArms(workspaceId)).filter(
    (row) => row.targetId !== targetId,
  );
  if (arm) arms.push(arm);
  await writeArms(workspaceId, arms);
  const key = keyOf(workspaceId, targetId);
  idleSince.delete(key);
  if (arm) armedKeys.add(key);
  else armedKeys.delete(key);
  await broadcast(workspaceId);
}

async function report(
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm,
  text: string,
): Promise<void> {
  try {
    const scope = armedByScope(workspaceId, arm);
    const state = await getChatStateService().getCompatibilityTabs(scope, {
      chatIds: [],
    });
    if (
      !state.tabs.some((tab) => tab.id === arm.armedBy.chatId && !tab.readOnly)
    )
      return;
    await getAppAdvisorWatcherService().deliverSystemMessage(
      { ...scope, chatId: arm.armedBy.chatId },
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
    validateTarget(input);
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
      await replaceArm(input.workspaceId, undefined, targetId);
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
    const forceBranchPins =
      input.unmergedLocalBranchDelete === 'force' &&
      (candidate.surface === 'single-repo' ||
        candidate.surface === 'multi-repo')
        ? (
            await readAutoArchiveBranches(
              input.workspaceId,
              input.targetId,
              candidate.surface,
              candidate.worktree,
            )
          ).flatMap(({ repoId, branchName }) =>
            branchName === undefined ? [] : [{ repoId, branchName }],
          )
        : undefined;
    const arm: WorkEntryAutoDeleteArm = {
      targetId,
      targetKind: candidate.worktree ? 'worktree' : 'work-entry',
      mode: input.archive ? 'archive' : 'delete',
      teardown: input.teardown ?? DEFAULT_WORK_ENTRY_AUTO_DELETE_TEARDOWN,
      unmergedLocalBranchDelete:
        input.unmergedLocalBranchDelete ??
        DEFAULT_WORK_ENTRY_AUTO_DELETE_UNMERGED_BRANCH,
      state: 'armed',
      armedAt: new Date().toISOString(),
      forceBranchPins,
      armedBy: { chatId: input.chatId, ...crossScope },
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
    await replaceArm(input.workspaceId, arm, targetId);
    const waiting = await waitingFor(candidate);
    const state = previous
      ? await getChatStateService().getCompatibilityTabs(
          armedByScope(input.workspaceId, previous),
          { chatIds: [] },
        )
      : undefined;
    const previousTitle =
      state?.tabs.find((tab) => tab.id === previous?.armedBy.chatId)?.title ??
      previous?.armedBy.chatId;
    const noEffect =
      candidate.worktree &&
      input.unmergedLocalBranchDelete !== undefined &&
      !(await readPreferencesFile()).deleteBranchOnArchive;
    requestEvaluation?.();
    return {
      ok: true,
      message: `Auto-${arm.mode === 'archive' ? 'archive' : 'delete'} is armed for ${describe(candidate)}. It will ${arm.mode} when no agents, workflows, or background work are active for 15 seconds.${waiting ? ` Waiting for: ${waiting}.` : ''}${previous ? ` Replaced the ${previous.mode} arm from chat “${previousTitle}”.` : ''}${noEffect ? ' unmergedLocalBranchDelete has no effect because Delete fully merged branches on archive is off; local branches will be kept.' : ''}`,
    };
  });
}

export async function listWorkEntryAutoDeleteSnapshots(): Promise<
  WorkEntryAutoDeleteWorkspaceSnapshot[]
> {
  return withArmWriter(async () => {
    const items = (await readAllSidebarItems()).items;
    const ids = new Set(items.map((item) => item.id));
    // Default Bot only: the only Bot until the Bot registry lists the rest.
    ids.add(APP_ADVISOR_PROJECT_ID);
    const attention = await readAttention([...ids]);
    return Promise.all(
      [...ids].map((id) =>
        snapshot(
          id,
          attention.filter((row) => row.workspaceId === id),
        ),
      ),
    );
  });
}

/** False when no arm was left to remove, such as after a removal finished. */
export async function disarmWorkEntryAutoDeleteByUser(
  request: WorkEntryAutoDeleteDisarmRequest,
): Promise<boolean> {
  return withArmWriter(async () => {
    validateTarget(request);
    const arm = (await readArms(request.workspaceId)).find(
      (arm) => arm.targetId === request.targetId,
    );
    if (!arm) return false;
    const candidate = await candidateFor(request.workspaceId, request.targetId);
    await replaceArm(request.workspaceId, undefined, request.targetId);
    await report(
      request.workspaceId,
      arm,
      `The user turned off auto-delete for ${candidate ? describe(candidate) : `work entry “${request.targetId}”`}.`,
    );
    return true;
  });
}

export async function resolveWorkEntryAutoDeleteBranch(
  request: WorkEntryAutoDeleteResolveBranchRequest,
): Promise<void> {
  validateTarget(request);
  if (request.answer === 'disarm') {
    await disarmWorkEntryAutoDeleteByUser(request);
    return;
  }
  if (request.answer !== 'delete-branch' && request.answer !== 'keep-branch')
    throw new Error('Invalid branch answer');
  const answer = request.answer;
  await withArmWriter(async () => {
    const arm = (await readArms(request.workspaceId)).find(
      (arm) => arm.targetId === request.targetId,
    );
    if (!arm || arm.state !== 'awaiting-branch-confirmation') return;
    if (!arm.confirmationId || arm.confirmationId !== request.confirmationId) {
      // Legacy arms get a fresh prompt. A response to an older prompt cannot
      // authorize the current prompt's targets.
      if (!arm.confirmationId) {
        await replaceArm(
          request.workspaceId,
          {
            ...arm,
            state: 'armed',
            branchAnswer: undefined,
            unmergedBranches: undefined,
          },
          request.targetId,
        );
        requestEvaluation?.();
      }
      throw new Error('The branch confirmation changed. Review it again.');
    }
    await replaceArm(
      request.workspaceId,
      {
        ...arm,
        state: 'armed',
        branchAnswer: answer,
        unmergedBranches: undefined,
      },
      request.targetId,
    );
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
    !(await readPreferencesFile()).deleteBranchOnArchive ||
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
    throw new Error(
      `branch ${unmerged.map(({ branchName }) => `“${branchName}”`).join(', ')} is not fully merged and unmergedLocalBranchDelete is error`,
    );
  return { kind: 'ask', unmerged };
}

/**
 * A custom Bot's arms file and work entries sit in its folder (CAN-7448).
 * Before the sweeper evaluates or publishes its arm, the Bot storage guard
 * must pass. A refusal (the Bot is gone, Labs is off or its folder holds a
 * link) keeps the arm as stored, restarts its settle window and skips it
 * until the guard passes again, without holding up any other arm. Every
 * other workspace returns false at once.
 */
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

async function evaluate(
  workspaceId: string,
  arm: WorkEntryAutoDeleteArm,
): Promise<void> {
  const key = keyOf(workspaceId, arm.targetId);
  let candidate: AutoArchiveCandidate | undefined;
  let removalStarted = false;
  try {
    candidate = await candidateFor(workspaceId, arm.targetId, arm.identity);
    if (!candidate || !sameIdentity(candidate, arm)) {
      await replaceArm(workspaceId, undefined, arm.targetId);
      return;
    }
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
        const current = await candidateFor(
          workspaceId,
          arm.targetId,
          arm.identity,
        );
        if (!current || !sameIdentity(current, arm))
          throw new WorkspaceTargetAutoArchiveExcludedError(
            'The target identity changed',
          );
        const recurring = await recurringAutomation(current);
        if (recurring) throw new Error(recurring);
        if (
          (await unavailableReason(current, true)) ||
          (await waitingFor(current))
        ) {
          idleSince.delete(key);
          return;
        }
        let confirmedBranches:
          | Awaited<ReturnType<typeof readAutoArchiveBranches>>
          | undefined;
        if (
          current.surface === 'single-repo' ||
          current.surface === 'multi-repo'
        ) {
          const { recovery, obsolete, recoveringQuarantine } =
            await inspectAutoDeleteRecovery(current, arm.mode);
          if (obsolete) {
            await replaceArm(workspaceId, undefined, arm.targetId);
            return;
          }
          if (
            recovery &&
            ((!recovery.actions.retry.eligible &&
              !recovery.actions.finishArchive.eligible) ||
              (current.recoveryOnly &&
                !recovery.actions.finishArchive.eligible))
          ) {
            idleSince.delete(key);
            const outcome = await recordCurrentAutoDeleteAttention(
              current,
              arm.mode,
            );
            if (outcome.status === 'attention' && outcome.fresh) {
              await report(
                workspaceId,
                arm,
                formatWorktreeRecoveryReason(outcome.recovery),
              );
            }
            return;
          }
          if (
            !recoveringQuarantine &&
            !recovery?.actions.finishArchive.eligible
          )
            confirmedBranches = await readAutoArchiveBranches(
              workspaceId,
              arm.targetId,
              current.surface,
              current.worktree,
            );
        }
        const branch = await branchPolicy(arm, confirmedBranches ?? []);
        if (branch.kind === 'ask') {
          await replaceArm(
            workspaceId,
            {
              ...arm,
              state: 'awaiting-branch-confirmation',
              unmergedBranches: [
                ...new Set(branch.unmerged.map(({ branchName }) => branchName)),
              ],
              branchAnswer: undefined,
              confirmationId: randomUUID(),
              branchConfirmation: branch.unmerged,
            },
            arm.targetId,
          );
          return;
        }
        // Git reads can await long enough for a new activity admission.
        if (idleSince.get(key) !== since || (await waitingFor(current))) {
          idleSince.delete(key);
          return;
        }
        removalStarted = true;
        // The row leaves the sidebar early in removal; let a host showing
        // the item navigate away now instead of at completion.
        removingKeys.add(key);
        let result: Awaited<ReturnType<typeof removeWorkspaceTarget>>;
        try {
          await broadcast(workspaceId);
          result = await removeWorkspaceTarget(
            current,
            {
              mode: arm.mode,
              teardown: arm.teardown,
              branch,
              confirmedBranches,
            },
            'agent',
          );
        } finally {
          removingKeys.delete(key);
        }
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
    // A chat outside the target armed it by name; SetWorkEntryAutoDelete there
    // would arm that chat's own work entry instead.
    const retry =
      arm.armedBy.projectId === undefined
        ? 'SetWorkEntryAutoDelete'
        : `SetProjectWorkEntryAutoDelete with projectId “${workspaceId}” and worktreeId “${arm.targetId}”`;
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
  let loaded = false;
  let running: Promise<void> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let previousActive = new Set<string>();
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
          if (!loaded) {
            loaded = true;
            const ids = new Set(
              (await readAllSidebarItems()).items.map((item) => item.id),
            );
            // Default Bot only: the only Bot until the Bot registry lists the rest.
            ids.add(APP_ADVISOR_PROJECT_ID);
            for (const id of ids)
              for (const arm of await readArms(id))
                armedKeys.add(keyOf(id, arm.targetId));
          }
          const refused = new Set<string>();
          for (const key of [...armedKeys]) {
            const [workspaceId, targetId] = key.split('\0');
            if (!workspaceId || !targetId) continue;
            if (await botArmRefused(workspaceId, key)) {
              refused.add(workspaceId);
              continue;
            }
            const arm = (await readArms(workspaceId)).find(
              (arm) => arm.targetId === targetId,
            );
            if (arm) await evaluate(workspaceId, arm);
            else armedKeys.delete(key);
          }
          for (const workspaceId of new Set(
            [...armedKeys].map((key) => key.split('\0')[0]),
          )) {
            if (workspaceId && !refused.has(workspaceId))
              await broadcast(workspaceId);
          }
        }
      })
        .catch((error: unknown) =>
          logMainProcessWarn('Auto-delete evaluation failed', error),
        )
        .finally(() => {
          running = undefined;
          if (stopped) return;
          if (settleTimer) clearTimeout(settleTimer);
          const remaining = [...idleSince.values()].map((since) =>
            Math.max(
              1,
              WORK_ENTRY_AUTO_DELETE_SETTLE_MS - (Date.now() - since),
            ),
          );
          if (remaining.length) {
            settleTimer = setTimeout(run, Math.min(...remaining));
            settleTimer.unref?.();
          }
        });
    });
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
      void withArmWriter(() => broadcast(workspaceId)).catch((error: unknown) =>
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
  const tick = setInterval(run, 60_000);
  tick.unref?.();
  run();
  return {
    stop: async () => {
      stopped = true;
      if (requestEvaluation === run) requestEvaluation = undefined;
      clearInterval(tick);
      if (settleTimer) clearTimeout(settleTimer);
      unsubscribers.forEach((unsubscribe) => unsubscribe());
      await running;
      idleSince.clear();
      refusedBotKeys.clear();
    },
  };
}
