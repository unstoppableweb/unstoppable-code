import { createHash } from 'node:crypto';
import {
  HOOK_PAUSED_MESSAGE,
  HOOK_PAUSE_UNKNOWN_CODE,
  hookTargetKey,
  recordedHookPause,
  type HookPausePolicy,
} from '@canopy/core-runtime/node/initiated-work/hook-firing';
import type {
  InitiatedWorkResumer,
  InitiatedWorkResumption,
} from '@canopy/core-runtime/node/initiated-work/engine';
import { OperationRecoveryUnavailableError } from '@canopy/core-runtime/node/operations/service';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { OperationRecovery } from '@canopy/core-runtime/node/operations';
import {
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
  worktreeStorageKeyOfRow,
  type WorktreeKeyRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  HookRunRequest,
  HookRunResponse,
  HookDescriptor,
} from '@canopy/desktop-shared/types';
import type { ChatHookAction, HookAction } from '@canopy/desktop-shared/hooks';
import {
  CORE_HOOK_SOURCE_LAYER_KEYS,
  CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG,
  isHookKeyPaused,
  InitiatedWorkHookOriginContextSchema,
  type InitiatedWorkHookOriginContext,
  type InitiatedWorkRunRecord,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import type { BrowserWindow } from 'electron';
import { entryPresent } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import type { HookRunHistoryRecord } from '../canopy-runtime/daemon-hooks-route';
import { resolveHookForRun } from '../services/hooks-service';
import { RemoteControlServiceError } from '../services/remote-control-service-error';
import {
  PR_ADVANCE_SOURCE,
  readCurrentPrTrackingSnapshot,
  settlePrTrackingState,
} from './github-pr-hook-state';
import {
  getHookFiring,
  getHookFiringIfAvailable,
  getHookInitiatedWork,
  type HookProjectOwner,
  readPausedHookKeys,
  readWorktreePause,
  resolveHookProjectOwner,
  setDaemonHookRunHost,
} from './hook-initiated-work';
import { hookClientPresence } from './hook-client-presence';
import { resumedHookRunBody, type RunHookOptions } from './hook-runner';
import { hookShutdownSignal } from './hook-shutdown';
import { logMainProcessWarn } from './main-process-logging';
import { readPreferencesFile } from './preferences-store';
import { prHookOccurrencePullRequest } from './pr-hook-occurrence';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';
import { readWorktreesAuthoritatively } from './hook-queue-retry';
import { assertWorkspaceTargetRuntimeStartAllowed } from './workspace-target-exclusion';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';

export { readWorktreesAuthoritatively };

interface HookRunLocation {
  workspaceId: string;
  worktreeId: string;
  context: InitiatedWorkHookOriginContext;
}

function locate(operation: OperationRecord): HookRunLocation {
  const context = InitiatedWorkHookOriginContextSchema.parse(
    operation.origin.context,
  );
  const { workspaceId, worktreeId } = operation.scope;
  if (workspaceId === undefined || worktreeId === undefined)
    throw new Error('A hook run names no worktree.');
  return { workspaceId, worktreeId, context };
}

type HookTarget = Pick<
  InitiatedWorkHookOriginContext,
  'triggerName' | 'target' | 'repoId'
>;

type HookTargetLocation = Omit<HookRunLocation, 'context'> & {
  context: HookTarget;
};

function runRequest(location: HookTargetLocation): HookRunRequest {
  const { workspaceId, worktreeId, context } = location;
  if (context.target === 'project')
    return {
      target: 'project',
      projectId: workspaceId,
      worktreeId,
      triggerName: context.triggerName,
    };
  if (context.target === 'workspace-root')
    return {
      target: 'workspace-root',
      workspaceId,
      worktreeId,
      triggerName: context.triggerName,
    };
  return {
    target: 'workspace-repo',
    workspaceId,
    worktreeId,
    repoId: context.repoId ?? '',
    triggerName: context.triggerName,
  };
}

const invalidated = (message: string): InitiatedWorkResumption<never> => ({
  status: 'invalidated',
  message,
});

export type HookRunEvents = (
  projectId: string,
  worktreeId: string,
) => Pick<RunHookOptions, 'onStarted' | 'onOutput' | 'onComplete'>;

type StoppedHook = { status: 'invalidated'; message: string };

function inRecordedWorktree<T>(
  operation: OperationRecord,
  worktrees: readonly WorktreeKeyRow[],
  run: (operation: OperationRecord, row?: WorktreeKeyRow) => Promise<T>,
): Promise<T> {
  const { workspaceId, worktreeId } = locate(operation);
  const row =
    worktrees.find((worktree) => worktree.uuid === worktreeId) ??
    worktrees.find(
      (worktree) => worktreeStorageKeyOfRow(worktree) === worktreeId,
    );
  if (!row) return run(operation);
  return runWithCapturedWorktreeKeys(
    captureWorktreeKeys(workspaceId, row),
    () =>
      run(
        {
          ...operation,
          scope: { ...operation.scope, worktreeId: row.uuid },
        },
        row,
      ),
  );
}

export type QueuedHookRevalidation =
  | {
      status: 'valid';
      hook: HookDescriptor;
      action: HookAction;
      cwd: string;
      worktree?: WorktreeKeyRow;
      confirm?: () => Promise<boolean | StoppedHook | null>;
    }
  | StoppedHook;

export function hookPromptDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const OWNER_UNREAD_REASON =
  "Couldn't read this project's owner. Trying again. You can cancel it.";
const PAUSES_UNREAD_REASON =
  "Couldn't read this worktree's paused hooks. Trying again. You can cancel it.";

async function resolveRecoveredHook(
  location: HookTargetLocation,
): ReturnType<typeof resolveHookForRun> {
  const snapshot = await readWorkspaceConfigDetailed(
    location.workspaceId,
  ).catch(() => null);
  if (!snapshot || snapshot.authority === 'unreadable')
    throw new OperationRecoveryUnavailableError(
      "Couldn't read the hook settings. Trying again.",
    );
  if (snapshot.ownerMalformed)
    throw new OperationRecoveryUnavailableError(OWNER_UNREAD_REASON);
  return resolveHookForRun(runRequest(location), snapshot.config);
}

const REMOVAL_REASON =
  "Waiting for this worktree's removal to finish. You can cancel it.";

function assertNotBeingRemoved({
  workspaceId,
  worktreeId,
}: HookRunLocation): void {
  try {
    assertWorkspaceTargetRuntimeStartAllowed(workspaceId, worktreeId);
  } catch {
    throw new OperationRecoveryUnavailableError(REMOVAL_REASON);
  }
}

function matchChat(
  context: InitiatedWorkHookOriginContext,
  hook: HookDescriptor,
  prompt: string | undefined,
): ChatHookAction {
  const binding = context.chatBinding;
  if (
    !binding?.uniqueSource ||
    !binding.definitionSource ||
    !CORE_HOOK_SOURCE_LAYER_KEYS.some(
      (source) => source === binding.definitionSource,
    ) ||
    !binding.conditionDigest
  )
    throw new OperationRecoveryUnavailableError(
      "Couldn't identify the original chat action when this prompt was queued. You can cancel it.",
    );
  if (prompt === undefined || hookPromptDigest(prompt) !== binding.promptDigest)
    throw new OperationRecoveryUnavailableError(
      'The saved prompt does not match the queued prompt. You can cancel it.',
    );
  const matches = hook.actions.filter(
    (action): action is ChatHookAction =>
      action.type === 'chat' &&
      hookPromptDigest(action.prompt.trim()) === binding.sourceDigest,
  );
  if (
    hook.definitionSource !== binding.definitionSource ||
    matches.length !== 1 ||
    hookPromptDigest(JSON.stringify(matches[0]['if-command'] ?? null)) !==
      binding.conditionDigest
  )
    throw new OperationRecoveryUnavailableError(
      "Couldn't match the original chat action. Restore its unique template or cancel this prompt.",
    );
  const action = matches[0];
  return binding.planMode ? { ...action, planMode: true } : action;
}

const PULL_REQUEST_UNREAD_REASON =
  "Couldn't read this hook's pull request. Trying again.";

async function pullRequestMismatch(
  location: HookRunLocation,
  pullRequest: NonNullable<InitiatedWorkHookOriginContext['pullRequest']>,
  repoStorageKey: string,
  signal: AbortSignal,
  isChat: boolean,
): Promise<string | undefined> {
  const { workspaceId, worktreeId } = location;
  const trackedRepo = { projectId: workspaceId, worktreeId, repoStorageKey };
  await settlePrTrackingState(trackedRepo, (subject) =>
    getHookInitiatedWork().sourceHead(PR_ADVANCE_SOURCE, subject),
  );
  const { snapshot, currentSnapshotPath } = await readCurrentPrTrackingSnapshot(
    { ...trackedRepo, signal, strict: true },
  ).catch(() => {
    signal.throwIfAborted();
    throw new OperationRecoveryUnavailableError(PULL_REQUEST_UNREAD_REASON);
  });
  if (!snapshot) {
    if (await entryPresent(currentSnapshotPath))
      throw new OperationRecoveryUnavailableError(PULL_REQUEST_UNREAD_REASON);
    if (isChat) assertNotBeingRemoved(location);
    return 'This pull request is no longer tracked.';
  }
  return pullRequest.number !== snapshot.pr.number ||
    pullRequest.repository.toLowerCase() !==
      snapshot.repository.fullName.toLowerCase()
    ? 'This worktree now tracks another pull request than the one this hook fired for.'
    : undefined;
}

const WAIT_REASONS: Readonly<Record<string, string | undefined>> = {
  splitLock:
    'Waiting for the Split PR in this worktree to finish. You can cancel it.',
  owner: OWNER_UNREAD_REASON,
  deletionFence: REMOVAL_REASON,
};

interface QueuedHookCheck {
  readonly location: HookRunLocation;
  readonly operation: OperationRecord;
  readonly actionIndex: number;
  readonly actionType: 'chat' | 'pipeline';
  readonly signal: AbortSignal;
  readonly prompt?: string;
}

async function checkQueuedHook(
  check: QueuedHookCheck,
  owner?: HookProjectOwner,
): Promise<QueuedHookRevalidation> {
  const { location, operation, actionIndex, actionType, signal } = check;
  const { workspaceId, worktreeId, context } = location;
  const isChat = actionType === 'chat';
  let wait: Error | undefined;
  const waitFor = (error: unknown): void => {
    wait ??= error instanceof Error ? error : new Error(String(error));
  };
  let resolved: Awaited<ReturnType<typeof resolveHookForRun>> | undefined;
  try {
    resolved = await resolveRecoveredHook(location);
  } catch (error) {
    if (
      error instanceof RemoteControlServiceError &&
      error.code === 'not_found'
    ) {
      if (isChat) assertNotBeingRemoved(location);
      return {
        status: 'invalidated',
        message: "This hook's repository is no longer in the project.",
      };
    }
    if (
      !isChat &&
      error instanceof CanopyOperationError &&
      error.payload.code === CORE_INITIATED_WORK_SOURCE_UNSAFE_CONFIG
    )
      return { status: 'invalidated', message: error.payload.message };
    waitFor(error);
  }
  let candidate: QueuedHookRevalidation | undefined;
  if (resolved) {
    const { hook } = resolved;
    if (!hook || hook.hookKey !== operation.origin.sourceId) {
      if (isChat) assertNotBeingRemoved(location);
      return {
        status: 'invalidated',
        message: 'This hook is no longer configured.',
      };
    }
    const action = isChat
      ? matchChat(context, hook, check.prompt)
      : hook.actions[actionIndex];
    if (!action || action.type !== actionType)
      return {
        status: 'invalidated',
        message: "This hook's action changed, so the queued work was not run.",
      };
    candidate = { status: 'valid', hook, action, cwd: resolved.cwd };
    if (owner === undefined && context.pullRequest)
      try {
        const mismatch = await pullRequestMismatch(
          location,
          context.pullRequest,
          resolved.repoStorageKey,
          signal,
          isChat,
        );
        if (mismatch !== undefined)
          return { status: 'invalidated', message: mismatch };
      } catch (error) {
        waitFor(error);
      }
  }
  const pause =
    recordedHookPause(context) === 'enforce'
      ? await readWorktreePause(workspaceId, worktreeId).catch(
          () => 'unknown' as const,
        )
      : undefined;
  if (pause === null)
    return {
      status: 'invalidated',
      message: 'This worktree no longer exists.',
    };
  for (const gate of await getHookFiring().recoveredGates(
    operation,
    resolved?.hook?.actions ?? [],
    pause,
    owner,
  )) {
    const verdict = gate.check();
    if (verdict.decision === 'passed') continue;
    const reason =
      verdict.decision === 'refused'
        ? WAIT_REASONS[gate.gate]
        : verdict.code === HOOK_PAUSE_UNKNOWN_CODE
          ? PAUSES_UNREAD_REASON
          : undefined;
    if (reason === undefined)
      return {
        status: 'invalidated',
        message:
          verdict.decision === 'skipped'
            ? verdict.message
            : verdict.failure.message,
      };
    waitFor(new OperationRecoveryUnavailableError(reason));
  }
  if (wait || !candidate)
    throw wait ?? new Error('The queued hook could not be checked.');
  return candidate;
}

function checkInWorktree(
  worktrees: readonly WorktreeKeyRow[],
  recordedOperation: OperationRecord,
  recordedCheck: Omit<QueuedHookCheck, 'location' | 'operation'>,
): Promise<QueuedHookRevalidation> {
  return inRecordedWorktree(
    recordedOperation,
    worktrees,
    async (operation, row) => {
      if (!row)
        return {
          status: 'invalidated',
          message: 'This worktree no longer exists.',
        };
      const location = locate(operation);
      const { workspaceId, worktreeId, context } = location;
      const check = { ...recordedCheck, location, operation };
      const again = async (): Promise<QueuedHookRevalidation> =>
        checkQueuedHook(
          check,
          await resolveHookProjectOwner(workspaceId, worktreeId),
        );
      const first = await checkQueuedHook(check);
      const result =
        first.status === 'valid' &&
        check.actionType === 'chat' &&
        context.pullRequest
          ? await again()
          : first;
      if (result.status !== 'valid') return result;
      const valid = { ...result, worktree: row };
      if (check.actionType === 'chat') return valid;
      const snapshot = stableStringify([result.hook, result.cwd]);
      return {
        ...valid,
        confirm: () =>
          runWithCapturedWorktreeKeys(
            captureWorktreeKeys(workspaceId, row),
            async () => {
              const current = await again().catch(() => null);
              if (current?.status !== 'valid') return current;
              return stableStringify([current.hook, current.cwd]) === snapshot;
            },
          ),
      };
    },
  );
}

export async function readRecoveredChatAction(
  operation: OperationRecord,
  prompt: string,
  signal: AbortSignal = hookShutdownSignal,
): Promise<{ action: ChatHookAction } | { message: string }> {
  const list = await readWorkspaceWorktreesDetailed(
    locate(operation).workspaceId,
  ).catch(() => null);
  if (!list || (list.authority !== 'ok' && list.authority !== 'absent'))
    throw new OperationRecoveryUnavailableError(
      "Couldn't read this project's worktrees. Trying again.",
    );
  const checked = await checkInWorktree(list.worktrees, operation, {
    actionIndex: 0,
    actionType: 'chat',
    signal,
    prompt,
  });
  if (checked.status === 'invalidated') return { message: checked.message };
  if (checked.action.type !== 'chat')
    throw new OperationRecoveryUnavailableError(
      "Couldn't identify the original chat action.",
    );
  return { action: checked.action };
}

export interface WaitingHookSource extends HookTarget {
  readonly hookKey: string;
  readonly pause: HookPausePolicy;
}

export async function readWaitingHookActions(
  workspaceId: string,
  worktreeId: string,
  source: WaitingHookSource,
): Promise<{ actions: readonly ChatHookAction[] } | { message: string }> {
  if (source.pause === 'enforce') {
    const paused = await readPausedHookKeys(workspaceId, worktreeId).catch(
      () => {
        throw new OperationRecoveryUnavailableError(PAUSES_UNREAD_REASON);
      },
    );
    if (isHookKeyPaused(paused, source.hookKey))
      return { message: HOOK_PAUSED_MESSAGE };
  }
  const hook = await resolveRecoveredHook({
    workspaceId,
    worktreeId,
    context: source,
  }).then(
    (resolved) => resolved.hook,
    (error: unknown) => {
      if (
        error instanceof RemoteControlServiceError &&
        error.code === 'not_found'
      )
        return null;
      throw error;
    },
  );
  return {
    actions:
      hook?.hookKey === source.hookKey
        ? hook.actions.filter(
            (action): action is ChatHookAction => action.type === 'chat',
          )
        : [],
  };
}

export async function revalidateQueuedHookWork(
  operation: OperationRecord,
  actionIndex: number,
  actionType: 'chat' | 'pipeline',
  signal: AbortSignal,
  prompt?: string,
): Promise<QueuedHookRevalidation> {
  const worktrees = await readWorktreesAuthoritatively(
    locate(operation).workspaceId,
    signal,
  );
  return checkInWorktree(worktrees, operation, {
    actionIndex,
    actionType,
    signal,
    prompt,
  });
}

async function resume(
  operation: OperationRecord,
  getWindow: () => BrowserWindow | null,
  events: HookRunEvents,
  signal: AbortSignal,
): Promise<InitiatedWorkResumption<HookRunResponse>> {
  const { workspaceId, context } = locate(operation);
  if (!context.triggerName.startsWith('pr:'))
    return invalidated(
      "This hook's trigger details were not kept across the restart, so it was not run again.",
    );
  const worktrees = await readWorktreesAuthoritatively(workspaceId, signal);
  return inRecordedWorktree(operation, worktrees, (recorded, row) =>
    row
      ? resumeInWorktree(recorded, getWindow, events)
      : Promise.resolve(invalidated('This worktree no longer exists.')),
  );
}

async function resumeInWorktree(
  operation: OperationRecord,
  getWindow: () => BrowserWindow | null,
  events: HookRunEvents,
): Promise<InitiatedWorkResumption<HookRunResponse>> {
  const location = locate(operation);
  const { workspaceId, worktreeId, context } = location;
  let resolved: Awaited<ReturnType<typeof resolveHookForRun>>;
  try {
    resolved = await resolveHookForRun(runRequest(location));
  } catch {
    return invalidated("This hook's repository is no longer in the project.");
  }
  const { hook } = resolved;
  if (!hook || hook.hookKey !== operation.origin.sourceId)
    return invalidated('This hook is no longer configured.');
  const engine = getHookInitiatedWork();
  const trackedRepo = {
    projectId: workspaceId,
    worktreeId,
    repoStorageKey: resolved.repoStorageKey,
  };
  const unread = (): never => {
    throw new OperationRecoveryUnavailableError(PULL_REQUEST_UNREAD_REASON);
  };
  await settlePrTrackingState(trackedRepo, (subject) =>
    engine.sourceHead(PR_ADVANCE_SOURCE, subject),
  ).catch(unread);
  const snapshotRef = await readCurrentPrTrackingSnapshot({
    ...trackedRepo,
    strict: true,
  }).catch(unread);
  if (!snapshotRef.snapshot) {
    if (await entryPresent(snapshotRef.currentSnapshotPath)) return unread();
    return invalidated('This pull request is no longer tracked.');
  }
  const firedFor =
    context.pullRequest ??
    (operation.origin.occurrenceKey !== undefined
      ? prHookOccurrencePullRequest(operation.origin.occurrenceKey)
      : null);
  if (!firedFor)
    return invalidated(
      'The pull request this hook was run for is not known, so it was not run again.',
    );
  if (
    firedFor.number !== snapshotRef.snapshot.pr.number ||
    firedFor.repository.toLowerCase() !==
      snapshotRef.snapshot.repository.fullName.toLowerCase()
  )
    return invalidated(
      'This worktree now tracks another pull request than the one this hook fired for.',
    );

  const gates = await getHookFiring().recoveredGates(operation, hook.actions);
  const prefs = await readPreferencesFile();
  const body = resumedHookRunBody({
    projectId: workspaceId,
    worktreeId,
    hook,
    cwd: resolved.cwd,
    invocation: context.invocation,
    pause: recordedHookPause(context),
    ...(operation.origin.occurrenceKey !== undefined
      ? { occurrenceKey: operation.origin.occurrenceKey }
      : {}),
    timeoutSeconds: prefs.scriptTimeoutMinutes * 60,
    currentSnapshot: snapshotRef.snapshot,
    currentSnapshotPath: snapshotRef.currentSnapshotPath,
    previousSnapshotPath: snapshotRef.previousSnapshotPath,
    getWindow,
    clientPresence: hookClientPresence(getWindow),
    ...events(workspaceId, worktreeId),
  });
  return {
    status: 'resume',
    request: { ...body, gates },
  };
}

export interface HookReconcileRetry {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly totalMs: number;
}

const RECONCILE_RETRY: HookReconcileRetry = {
  initialMs: 1_000,
  maxMs: 60_000,
  totalMs: 30 * 60_000,
};

async function resumeOnceReadable(
  operation: OperationRecord,
  signal: AbortSignal,
  retry: HookReconcileRetry,
  attempt: () => Promise<InitiatedWorkResumption<HookRunResponse>>,
): Promise<InitiatedWorkResumption<HookRunResponse>> {
  const deadline = Date.now() + retry.totalMs;
  for (let delay = retry.initialMs; ;) {
    let unread: OperationRecoveryUnavailableError;
    try {
      return await attempt();
    } catch (error) {
      if (
        !(error instanceof OperationRecoveryUnavailableError) ||
        Date.now() + delay > deadline
      )
        throw error;
      unread = error;
    }
    const stop = AbortSignal.any([signal, hookShutdownSignal]);
    if (!stop.aborted) {
      logMainProcessWarn(
        '[hook-recovery] Waiting to read the pull request of an interrupted hook run',
        { operationId: operation.operationId, retryInMs: delay },
      );
      const wait = AbortSignal.any([stop, AbortSignal.timeout(delay)]);
      await new Promise<void>((resolve) => {
        wait.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    signal.throwIfAborted();
    if (hookShutdownSignal.aborted) throw unread;
    delay = Math.min(delay * 2, retry.maxMs);
  }
}

function isUnavailable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('payload' in error))
    return false;
  const { payload } = error;
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'kind' in payload &&
    payload.kind === 'unavailable'
  );
}

async function readRecoveredRun(
  operation: OperationRecord,
  retry: HookReconcileRetry,
): Promise<HookRunHistoryRecord | undefined> {
  const { workspaceId, worktreeId } = locate(operation);
  const { readHookRunHistoryInDaemon } =
    await import('../canopy-runtime/daemon-hooks-route');
  const deadline = Date.now() + retry.totalMs;
  for (let delay = retry.initialMs; ;) {
    try {
      const [run] = await readHookRunHistoryInDaemon({
        projectId: workspaceId,
        worktreeId,
        operationId: operation.operationId,
        maxLines: 0,
      });
      return run;
    } catch (error) {
      if (!isUnavailable(error) || Date.now() + delay > deadline) throw error;
      logMainProcessWarn(
        '[hook-recovery] Waiting for the background service to reconcile a hook run',
        { operationId: operation.operationId, retryInMs: delay },
      );
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, retry.maxMs);
    }
  }
}

async function reconcile(
  operation: OperationRecord,
  retry: HookReconcileRetry,
): Promise<OperationRecovery> {
  const run = await readRecoveredRun(operation, retry);
  if (!run || run.status === 'running') return { status: 'lost' };
  const runLog = { kind: 'runLog' as const, id: run.runId };
  if (run.status === 'cancelled' && run.stoppedBy === 'commandGate') {
    const skipped: InitiatedWorkRunRecord = {
      disposition: 'skipped',
      gates: [],
      artifacts: [runLog],
      result: {
        status: 'stopped',
        exitCode: run.exitCode,
        durationMs: Math.max(0, Math.round(run.durationMs)),
      },
    };
    return { status: 'completed', outcome: skipped };
  }
  if (run.status === 'cancelled') return { status: 'cancelled' };
  const record: InitiatedWorkRunRecord = {
    disposition: 'ran',
    gates: [],
    artifacts: [runLog],
    result: {
      status: run.timedOut
        ? 'timedOut'
        : run.status === 'success'
          ? 'succeeded'
          : 'failed',
      exitCode: run.exitCode,
      durationMs: Math.max(0, Math.round(run.durationMs)),
    },
  };
  return { status: 'completed', outcome: record };
}

export function createHookResumer(
  getWindow: () => BrowserWindow | null,
  events: HookRunEvents = () => ({}),
  reconcileRetry: HookReconcileRetry = RECONCILE_RETRY,
): InitiatedWorkResumer<HookRunResponse> {
  return {
    targetKey: (operation) => {
      const { workspaceId, worktreeId, context } = locate(operation);
      return hookTargetKey(workspaceId, worktreeId, {
        target: context.target,
        ...(context.repoId !== undefined ? { repoId: context.repoId } : {}),
      });
    },
    resume: (operation, signal) =>
      resumeOnceReadable(operation, signal, reconcileRetry, () =>
        resume(operation, getWindow, events, signal),
      ),
    reconcile: (operation) => reconcile(operation, reconcileRetry),
  };
}

let started = false;

export function startHookRecovery(host: {
  getWindow: () => BrowserWindow | null;
  events: HookRunEvents;
  ledgerExists: () => boolean;
}): void {
  if (started) return;
  setDaemonHookRunHost(host);
  const engine = getHookFiringIfAvailable()?.initiatedWork;
  if (!engine) return;
  started = true;
  engine.registerResumer(
    'hook',
    createHookResumer(host.getWindow, host.events),
  );
  void startHookQueueRecovery(host).catch((error: unknown) =>
    logMainProcessWarn('[hooks] could not recover queued hook work', error),
  );
  if (!host.ledgerExists()) return;
  void engine.whenRecovered().catch((error: unknown) => {
    logMainProcessWarn(
      '[hooks] could not recover interrupted hook runs',
      error,
    );
  });
}

async function startHookQueueRecovery(host: {
  getWindow: () => BrowserWindow | null;
}): Promise<void> {
  const { registerHookChatQueueHost } = await import('./hook-chat');
  registerHookChatQueueHost(host.getWindow);
  const { registerHookPipelineQueueHost } = await import('./hook-pipeline');
  registerHookPipelineQueueHost(host.getWindow);
}
