import { isChatLearningFlagEnabled } from './transcript-learning-gate';
import {
  type ChatActiveSessionInfo,
  type LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import {
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  getAllActiveSessionInfos,
  subscribeChatSessionActivity,
} from '@canopy/core-runtime/node/agent/session';
import { isE2eBuild } from '../../lib/e2e-gate';
import {
  BACKGROUND_HELPER_PRIORITIES,
  enqueueBackgroundHelperTask,
} from '../../lib/background-helper-queue';
import { readPreferencesFile } from '../../lib/preferences-store';
import { isConsolidationInputClean } from '@canopy/memory-consolidation/input';
import { broadcastLocalMemoryChanged } from './change-events';
import { localMemoryConsolidationHygiene } from './consolidation-hygiene';
import { localMemoryScopeDir } from './scope-resolver';
import { isSyncedMemoryReplica } from './replica-hooks';
import {
  beginLocalMemoryConsolidationRun,
  endLocalMemoryConsolidationRun,
} from './consolidation-run-tracker';
import {
  consolidationRunOutcome,
  readConsolidationState,
  recordConsolidationRun,
  seedLegacyFailureEpisode,
  type ConsolidationRunOutcome,
  type ConsolidationState,
} from './consolidation-state';
import type { RunConsolidationResult } from './consolidation-task';
import { resolveLocalMemoryRunModel } from './helper-model';
import { isHelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import { resolveLocalMemoryPolicy } from './policy';
import { resolveMemoryWorkspaceId } from './workspace-scope';

export const LOCAL_MEMORY_CONSOLIDATION_DEBOUNCE_MS = 5 * 60_000;
export const LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS = 60 * 60_000;

interface ConsolidationScope {
  scopeDir: string;
  request: LocalMemoryScopeRequest;
}

interface DebouncedScope {
  timer: ReturnType<typeof setTimeout>;
  request: LocalMemoryScopeRequest;
}

const debounceTimers = new Map<string, DebouncedScope>();
const cancellationEpochs = new Map<string, number>();
const inFlight = new Set<string>();
const pendingAfterFlight = new Map<string, ConsolidationScope>();
const lastRunAt = new Map<string, number>();
let previousSessions = new Map<string, ChatActiveSessionInfo>();
let unsubscribeSessionActivity: (() => void) | null = null;
let started = false;
let e2ePass: OneShotPass | undefined;
interface OneShotPass {
  cancelled: boolean;
}

let sessionActivityChain: Promise<void> = Promise.resolve();

function sessionKey(session: ChatActiveSessionInfo): string {
  return `${session.projectId}/${session.worktreeId}/${session.chatId}`;
}

function isSessionBusy(session: ChatActiveSessionInfo): boolean {
  return session.turnActive || session.pendingMessageCount > 0;
}

function currentSessions(): ChatActiveSessionInfo[] {
  return getAllActiveSessionInfos();
}

function currentRelevantSessions(): ChatActiveSessionInfo[] {
  return currentSessions().filter(
    (session) => !isBotProjectId(session.projectId),
  );
}

function scopeForRequest(request: LocalMemoryScopeRequest): ConsolidationScope {
  return { request, scopeDir: localMemoryScopeDir(request) };
}

function userScope(): ConsolidationScope {
  return scopeForRequest({ scope: 'user' });
}

function scopeRequest(scope: ConsolidationScope): LocalMemoryScopeRequest {
  return scope.request;
}

function workspaceScope(workspaceId: string): ConsolidationScope {
  return scopeForRequest({ scope: 'workspace', workspaceId });
}

function botScope(botId: BotId): ConsolidationScope {
  return scopeForRequest({ scope: 'bot', botId });
}

function scopeWorkspaceId(scope: ConsolidationScope): string | undefined {
  switch (scope.request.scope) {
    case 'user':
    case 'bot':
      return undefined;
    case 'workspace':
      return scope.request.workspaceId;
  }
}

/**
 * Resolve the REAL memory workspace a session writes to. Sentinel sessions
 * (plan-explore / code-review / legacy cowork) carry a sentinel project id
 * with the real target behind a registry lookup; comparing or keying scopes
 * by the raw `projectId` would schedule consolidation for never-written
 * sentinel directories and miss the resolved store. Null means the session
 * has no workspace memory scope at all.
 */
async function resolveSessionWorkspaceId(
  session: ChatActiveSessionInfo,
): Promise<string | null> {
  return resolveMemoryWorkspaceId({
    projectId: session.projectId,
    worktreeId: session.worktreeId,
  });
}

async function botScopeIdForSession(
  session: ChatActiveSessionInfo,
): Promise<BotId | null> {
  const policy = await resolveLocalMemoryPolicy(session);
  return policy.kind === 'bot' ? policy.botId : null;
}

async function isScopeIdle(scope: ConsolidationScope): Promise<boolean> {
  if (scope.request.scope === 'bot') {
    const projectId = projectIdForBotId(scope.request.botId);
    const policy = await resolveLocalMemoryPolicy({
      projectId,
      worktreeId: projectId,
    });
    if (policy.kind !== 'bot' || policy.botId !== scope.request.botId)
      return false;
    for (const session of currentSessions()) {
      if (!isBotProjectId(session.projectId) || !isSessionBusy(session))
        continue;
      const sessionPolicy = await resolveLocalMemoryPolicy(session);
      if (
        sessionPolicy.kind === 'bot' &&
        sessionPolicy.botId === scope.request.botId
      )
        return false;
    }
    return true;
  }
  const busySessions = currentRelevantSessions().filter(isSessionBusy);
  if (scope.request.scope === 'user') {
    // User-scope memory can be written from any session, including a Bot
    // chat whose memory is on (BOTS-25 phase 02c, R3-D07).
    if (busySessions.length > 0) return false;
    for (const session of currentSessions()) {
      if (!isBotProjectId(session.projectId) || !isSessionBusy(session))
        continue;
      if ((await botScopeIdForSession(session)) !== null) return false;
    }
    return true;
  }
  for (const session of busySessions) {
    if (
      (await resolveSessionWorkspaceId(session)) === scope.request.workspaceId
    ) {
      return false;
    }
  }
  return true;
}

function cancelScope(scope: ConsolidationScope): void {
  cancelScopeDir(scope.scopeDir);
}

function cancelScopeDir(scopeDir: string): void {
  const timer = debounceTimers.get(scopeDir);
  if (timer) clearTimeout(timer.timer);
  debounceTimers.delete(scopeDir);
  cancellationEpochs.set(scopeDir, (cancellationEpochs.get(scopeDir) ?? 0) + 1);
}

async function scheduleScope(
  scope: ConsolidationScope,
  delayMs = LOCAL_MEMORY_CONSOLIDATION_DEBOUNCE_MS,
): Promise<void> {
  if (!started || !(await isScopeIdle(scope))) {
    return;
  }
  // `started` may have flipped during the async idleness check; a timer set
  // now would survive stopLocalMemoryConsolidationScheduler's sweep.
  if (!started) {
    return;
  }
  const existingTimer = debounceTimers.get(scope.scopeDir);
  if (existingTimer) clearTimeout(existingTimer.timer);
  const timer = setTimeout(() => {
    debounceTimers.delete(scope.scopeDir);
    void attemptScopeConsolidation(scope);
  }, delayMs);
  timer.unref?.();
  debounceTimers.set(scope.scopeDir, { timer, request: scope.request });
}

export async function requestLocalMemoryConsolidation(
  request: LocalMemoryScopeRequest,
): Promise<void> {
  if (!started) {
    return;
  }
  await scheduleScope(scopeForRequest(request));
}

/**
 * Arms the scope again after `delayMs` for a run the memory sync engine
 * dropped as worth retrying (design §12.1 step 8): that run committed
 * nothing, so its hourly stamp is cleared instead of holding the retry back.
 */
export async function retryLocalMemoryConsolidation(
  request: LocalMemoryScopeRequest,
  delayMs: number,
): Promise<void> {
  if (!started) return;
  const scope = scopeForRequest(request);
  lastRunAt.delete(scope.scopeDir);
  await scheduleScope(scope, delayMs);
}

function isWithinHourlyCap(lastConsolidatedAt: string | undefined): boolean {
  if (lastConsolidatedAt === undefined) {
    return false;
  }
  const timestamp = Date.parse(lastConsolidatedAt);
  return (
    Number.isFinite(timestamp) &&
    Date.now() - timestamp < LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS
  );
}

function scopeEpochIsCurrent(
  scope: ConsolidationScope,
  epoch: number,
  pass?: OneShotPass,
): boolean {
  return (
    (started || (pass !== undefined && !pass.cancelled)) &&
    (cancellationEpochs.get(scope.scopeDir) ?? 0) === epoch
  );
}

async function schedulerMayWrite(
  scope: ConsolidationScope,
  epoch: number,
  pass?: OneShotPass,
): Promise<boolean> {
  // Every await below yields to cancellations (stop, new turn activity), so
  // the started-state + epoch must be rechecked after EACH await, and
  // idleness re-confirmed immediately before the write is granted.
  if (!scopeEpochIsCurrent(scope, epoch, pass)) {
    return false;
  }
  if (!(await isScopeIdle(scope))) {
    return false;
  }
  if (!scopeEpochIsCurrent(scope, epoch, pass)) {
    return false;
  }
  const preferences = await readPreferencesFile().catch(() => null);
  if (preferences?.localMemoryEnabled !== true) {
    return false;
  }
  if (!scopeEpochIsCurrent(scope, epoch, pass)) {
    return false;
  }
  if (!(await isScopeIdle(scope))) {
    return false;
  }
  return scopeEpochIsCurrent(scope, epoch, pass);
}

async function evaluateScopeStaleAlert(
  scope: ConsolidationScope,
  pass?: OneShotPass,
  state?: ConsolidationState | null,
  shouldContinue?: () => Promise<boolean>,
): Promise<void> {
  if (pass !== undefined || !started) {
    return;
  }
  // A synced replica's consolidation lifecycle belongs to the sync engine
  // (for example, a peer holding the lease reports `cancelled`), so do not
  // emit local stale alerts for synced replicas.
  if (await isSyncedMemoryReplica(scope.scopeDir).catch(() => true)) {
    return;
  }
  if (!started) {
    return;
  }
  const currentState =
    state !== undefined
      ? state
      : await readConsolidationState(scope.scopeDir).catch(() => null);
  if (!started) {
    return;
  }
  if (
    currentState !== null &&
    (currentState.lastResult === 'failed' ||
      currentState.lastResult === 'cancelled') &&
    currentState.failureEpisodeStartedAt === undefined
  ) {
    // Legacy state without a saved failure-episode record: seed and save the
    // episode start from retained history (or now) and do not alert on this
    // first evaluation. Subsequent preflight and post-run stale checks both
    // read that single saved anchor.
    const seedAdmission =
      scope.request.scope === 'bot'
        ? shouldContinue
        : (): Promise<boolean> => Promise.resolve(started);
    if (seedAdmission && !(await seedAdmission())) {
      return;
    }
    await seedLegacyFailureEpisode(scope.scopeDir, {
      ...(seedAdmission ? { shouldContinue: seedAdmission } : {}),
    }).catch(() => null);
    return;
  }
  localMemoryConsolidationHygiene.evaluateStaleAlert(
    scope.scopeDir,
    currentState,
  );
}

async function attemptScopeConsolidation(
  scope: ConsolidationScope,
  pass?: OneShotPass,
): Promise<void> {
  if (!started && pass === undefined) {
    return;
  }
  if (inFlight.has(scope.scopeDir)) {
    pendingAfterFlight.set(scope.scopeDir, scope);
    return;
  }

  // Capture the cancellation epoch and reserve the in-flight slot BEFORE the
  // first await: a cancellation that lands during any preflight await bumps
  // the epoch past this snapshot, and concurrent attempts queue behind this
  // one instead of interleaving preflight reads.
  const epoch = cancellationEpochs.get(scope.scopeDir) ?? 0;
  const shouldContinue = (): Promise<boolean> =>
    schedulerMayWrite(scope, epoch, pass);
  const recordAdmittedOutcome = async (
    outcome: ConsolidationRunOutcome,
  ): Promise<void> => {
    if (scope.request.scope === 'bot') {
      if (!(await shouldContinue())) return;
      return recordConsolidationRun(scope.scopeDir, {
        ...outcome,
        shouldContinue,
      });
    }
    return recordConsolidationRun(scope.scopeDir, outcome);
  };
  inFlight.add(scope.scopeDir);
  try {
    if (!(await isScopeIdle(scope))) {
      return;
    }
    // Only the enabled flag is used here: the queued task reads preferences
    // again before resolving its model, since the user can change the memory
    // model while the task waits.
    const enabled =
      (await readPreferencesFile().catch(() => null))?.localMemoryEnabled ===
      true;
    if (!enabled) {
      cancelScope(scope);
      return;
    }

    const inMemoryLastRunAt = lastRunAt.get(scope.scopeDir) ?? 0;
    if (
      Number.isFinite(inMemoryLastRunAt) &&
      Date.now() - inMemoryLastRunAt < LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS
    ) {
      await scheduleScope(
        scope,
        LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS -
          (Date.now() - inMemoryLastRunAt),
      );
      return;
    }
    const state = await readConsolidationState(scope.scopeDir);
    await evaluateScopeStaleAlert(scope, pass, state, shouldContinue);
    const mostRecentRun = Math.max(
      inMemoryLastRunAt,
      state?.lastConsolidatedAt === undefined
        ? 0
        : Date.parse(state.lastConsolidatedAt),
    );
    if (
      Number.isFinite(mostRecentRun) &&
      Date.now() - mostRecentRun < LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS
    ) {
      await scheduleScope(
        scope,
        LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS - (Date.now() - mostRecentRun),
      );
      return;
    }

    // Keep the structured-helper/provider stack off Electron's startup import
    // path. This local module is only needed after a dirty scope survives the
    // five-minute debounce; local dynamic imports are safe in packaged main.
    const { collectConsolidationInput, runLocalMemoryConsolidation } =
      await import('./consolidation-task');
    // Learning may create the first inbox note, so run before the clean-input
    // short circuit. The ordinary debounce/queue remains the idle trigger.
    // Flag-off shipping path: one in-memory flag read; no import, await or I/O.
    if (scope.request.scope !== 'bot' && isChatLearningFlagEnabled()) {
      const { requestChatLearning } =
        await import('./transcript-learning-request');
      await requestChatLearning(scopeRequest(scope)).catch(() => {
        // Derived learning must not prevent explicit notes from consolidating.
        process.emitWarning(
          'Chat memory extraction failed; ordinary consolidation will continue.',
          { code: 'LOCAL_MEMORY_CHAT_LEARNING_FAILED' },
        );
      });
      if (!(await schedulerMayWrite(scope, epoch, pass))) return;
    }
    const preflight = await collectConsolidationInput(scope.scopeDir);
    if (isConsolidationInputClean(preflight)) {
      return;
    }
    if (state?.lastInputHash === preflight.inputHash) {
      return;
    }

    // Preflight awaited preferences/state/import/fs work; revalidate the
    // epoch and idleness before enqueueing so a cancellation during preflight
    // stops this stale attempt.
    if (!(await schedulerMayWrite(scope, epoch, pass))) {
      return;
    }

    await enqueueBackgroundHelperTask({
      priority: BACKGROUND_HELPER_PRIORITIES.memoryConsolidation,
      task: async (): Promise<void> => {
        // Revalidate once more when the queued slot actually runs; the queue
        // may have delayed this task past another cancellation.
        if (!(await schedulerMayWrite(scope, epoch, pass))) {
          return;
        }
        const latestState = await readConsolidationState(scope.scopeDir);
        const queuedInput = await collectConsolidationInput(scope.scopeDir);
        if (isConsolidationInputClean(queuedInput)) {
          return;
        }
        if (latestState && isWithinHourlyCap(latestState.lastConsolidatedAt)) {
          await scheduleScope(
            scope,
            LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS -
              (Date.now() - Date.parse(latestState.lastConsolidatedAt ?? '')),
          );
          return;
        }
        if (latestState?.lastInputHash === queuedInput.inputHash) return;
        // The queue may have held this task while the user chose another
        // memory model or turned memory off: resolve from what is saved now.
        const currentPreferences = await readPreferencesFile().catch(
          () => null,
        );
        if (
          currentPreferences?.localMemoryEnabled !== true ||
          !scopeEpochIsCurrent(scope, epoch, pass)
        ) {
          return;
        }
        // A manual run, rebuild or restore already executing for this scope
        // owns the write and its status; the scheduler re-arms through the
        // next idle transition. The scope is held before the model is
        // resolved, so a refusal below never overwrites that run's status.
        // The hourly stamp is only written once a run actually starts, so a
        // skipped attempt never throttles the next one.
        if (!beginLocalMemoryConsolidationRun(scope.scopeDir)) {
          return;
        }
        let run: Awaited<ReturnType<typeof resolveLocalMemoryRunModel>>;
        try {
          run = await resolveLocalMemoryRunModel(
            currentPreferences,
            scopeWorkspaceId(scope),
          );
        } catch (error) {
          endLocalMemoryConsolidationRun(scope.scopeDir);
          throw error;
        }
        if ('refusal' in run) {
          try {
            // A resolution error is a scheduler failure, handled and
            // recorded below like every other one.
            if (run.refusal.result === 'failed') {
              throw new Error(run.refusal.reason);
            }
            // Fail closed: the chosen memory model cannot run right now, or
            // the organization blocks it, and memory is never sent to
            // another model in its place. The status line says why; the next
            // idle transition tries again.
            await recordAdmittedOutcome(run.refusal);
          } finally {
            endLocalMemoryConsolidationRun(scope.scopeDir);
          }
          broadcastLocalMemoryChanged(scopeRequest(scope));
          return;
        }
        const { helperModel } = run;
        lastRunAt.set(scope.scopeDir, Date.now());
        broadcastLocalMemoryChanged(scopeRequest(scope));
        let result: RunConsolidationResult;
        try {
          const workspaceId = scopeWorkspaceId(scope);
          result = await runLocalMemoryConsolidation({
            scopeDir: scope.scopeDir,
            ...(workspaceId === undefined ? {} : { workspaceId }),
            ...helperModel,
            shouldContinue,
          });
          await recordAdmittedOutcome(consolidationRunOutcome(result));
        } finally {
          endLocalMemoryConsolidationRun(scope.scopeDir);
          broadcastLocalMemoryChanged(scopeRequest(scope));
        }
        if (result.status === 'partial') {
          await scheduleScope(scope, LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS);
          await evaluateScopeStaleAlert(scope, pass, undefined, shouldContinue);
          return;
        }
        if (result.status !== 'success' || !result.inputHash) {
          if (result.status !== 'clean' && result.status !== 'skipped') {
            await evaluateScopeStaleAlert(
              scope,
              pass,
              undefined,
              shouldContinue,
            );
          }
          return;
        }
        localMemoryConsolidationHygiene.recordSuccess(scope.scopeDir);
        if (
          (queuedInput.omittedImportFiles?.fileCount ?? 0) > 0 ||
          (result.linkHealth?.unresolvedLinks.length ?? 0) > 0
        ) {
          await scheduleScope(scope, LOCAL_MEMORY_CONSOLIDATION_HOURLY_CAP_MS);
        }
      },
    });
  } catch (error) {
    lastRunAt.set(scope.scopeDir, Date.now());
    const reason = error instanceof Error ? error.message : String(error);
    // Refused before any spawn: the provider is signed out with no billing
    // source (CAN-7062). A skip, not a failure: nothing was consumed and the
    // next idle transition tries again.
    const noBillingSource = isHelperNoBillingSourceError(error);
    if (!noBillingSource) {
      process.emitWarning(reason, {
        code: 'LOCAL_MEMORY_CONSOLIDATION_SCHEDULER_FAILED',
      });
    }
    await recordAdmittedOutcome({
      result: noBillingSource ? 'skipped' : 'failed',
      reason,
    }).catch(() => undefined);
    broadcastLocalMemoryChanged(scopeRequest(scope));
    if (!noBillingSource) {
      await evaluateScopeStaleAlert(scope, pass, undefined, shouldContinue);
    }
  } finally {
    inFlight.delete(scope.scopeDir);
    const pending = pendingAfterFlight.get(scope.scopeDir);
    pendingAfterFlight.delete(scope.scopeDir);
    if (pending && started && (await isScopeIdle(pending))) {
      void attemptScopeConsolidation(pending);
    }
  }
}

function handleSessionActivity(): void {
  if (!started) {
    return;
  }
  // Serialize the async activity handling so overlapping activity events
  // cannot interleave their `previousSessions` reads/writes or reorder
  // cancel/schedule pairs around the awaited workspace-id resolutions.
  sessionActivityChain = sessionActivityChain
    .then(() => processSessionActivity())
    .catch(() => undefined);
}

async function processSessionActivity(): Promise<void> {
  if (!started) {
    return;
  }
  const sessions = currentSessions();
  const current = new Map(
    sessions.map((session) => [sessionKey(session), session]),
  );
  const becameIdleWorkspaceIds = new Set<string>();
  const becameIdleBotIds = new Set<BotId>();
  let anySessionBecameIdle = false;

  for (const session of sessions) {
    if (isBotProjectId(session.projectId)) {
      const botId = await botScopeIdForSession(session);
      // With the Bot's memory on, its chat also reads and saves user memory
      // (R3-D07): a busy one cancels user consolidation, and its idle
      // transition schedules user memory as well as its own.
      if (isSessionBusy(session)) {
        if (botId !== null) {
          cancelScope(botScope(botId));
          cancelScope(userScope());
        }
        continue;
      }
      const previous = previousSessions.get(sessionKey(session));
      if (previous && isSessionBusy(previous) && botId !== null) {
        becameIdleBotIds.add(botId);
        anySessionBecameIdle = true;
      }
      continue;
    }
    if (isSessionBusy(session)) {
      const workspaceId = await resolveSessionWorkspaceId(session);
      if (workspaceId !== null) {
        cancelScope(workspaceScope(workspaceId));
      }
      cancelScope(userScope());
      continue;
    }
    const previous = previousSessions.get(sessionKey(session));
    if (previous && isSessionBusy(previous)) {
      anySessionBecameIdle = true;
      const workspaceId = await resolveSessionWorkspaceId(session);
      if (workspaceId !== null) {
        becameIdleWorkspaceIds.add(workspaceId);
      }
    }
  }

  for (const [key, previous] of Array.from(previousSessions.entries())) {
    if (!current.has(key) && isSessionBusy(previous)) {
      if (isBotProjectId(previous.projectId)) {
        const botId = await botScopeIdForSession(previous);
        if (botId !== null) {
          becameIdleBotIds.add(botId);
          anySessionBecameIdle = true;
        }
        continue;
      }
      anySessionBecameIdle = true;
      const workspaceId = await resolveSessionWorkspaceId(previous);
      if (workspaceId !== null) {
        becameIdleWorkspaceIds.add(workspaceId);
      }
    }
  }

  previousSessions = current;
  for (const workspaceId of Array.from(becameIdleWorkspaceIds)) {
    await scheduleScope(workspaceScope(workspaceId));
  }
  for (const botId of Array.from(becameIdleBotIds)) {
    await scheduleScope(botScope(botId));
  }
  if (anySessionBecameIdle) {
    // User-scope memory can be written by any session — including sentinel
    // sessions with no workspace resolution — so any idle transition re-arms
    // the user scope.
    await scheduleScope(userScope());
  }

  await readPreferencesFile()
    .then((preferences) => {
      if (!preferences.localMemoryEnabled) {
        for (const scopeDir of Array.from(debounceTimers.keys())) {
          cancelScopeDir(scopeDir);
        }
      }
    })
    .catch(() => undefined);
}

/** Explicit benchmark pass only; never starts subscriptions, timers or retries. */
export async function runLocalMemoryLearningPassForE2e(
  request: LocalMemoryScopeRequest,
): Promise<void> {
  if (!isE2eBuild()) throw new Error('Test-only memory pass unavailable');
  if (e2ePass !== undefined)
    throw new Error('Test-only memory pass already running');
  const scope = scopeForRequest(request);
  const pass: OneShotPass = { cancelled: false };
  e2ePass = pass;
  try {
    await attemptScopeConsolidation(scope, pass);
  } finally {
    e2ePass = undefined;
  }
}

export function startLocalMemoryConsolidationScheduler(): void {
  if (isE2eBuild() || started) {
    return;
  }
  started = true;
  previousSessions = new Map(
    currentSessions().map((session) => [sessionKey(session), session]),
  );
  unsubscribeSessionActivity = subscribeChatSessionActivity(
    handleSessionActivity,
  );
}

export function stopLocalMemoryConsolidationScheduler(): void {
  if (e2ePass) e2ePass.cancelled = true;
  if (!started && unsubscribeSessionActivity === null) {
    return;
  }
  started = false;
  unsubscribeSessionActivity?.();
  unsubscribeSessionActivity = null;
  for (const timer of Array.from(debounceTimers.values())) {
    clearTimeout(timer.timer);
  }
  const scopeDirs = new Set([
    ...Array.from(debounceTimers.keys()),
    ...Array.from(inFlight.values()),
  ]);
  for (const scopeDir of Array.from(scopeDirs)) {
    cancellationEpochs.set(
      scopeDir,
      (cancellationEpochs.get(scopeDir) ?? 0) + 1,
    );
  }
  debounceTimers.clear();
  pendingAfterFlight.clear();
  previousSessions.clear();
}
