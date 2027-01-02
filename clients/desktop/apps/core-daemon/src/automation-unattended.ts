import {
  StoredAutomationRunSchema,
  type CoreAutomationRunRecord,
  type WorkerPipelineWithoutAppRefusalReason,
} from '@canopy/protocol/canopy-core';
import {
  AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_SUFFIX,
  AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_SUFFIX,
  automationIfCommandIdempotencyVarNames,
  automationRunHoldsActivity,
  ifCommandKeyUsedMessage,
  isIdempotencyScopeMatch,
  parseIfCommandOutput,
  truncateIfCommandOutput,
  type DaemonScheduleUnsupportedReason,
} from '@canopy/protocol/automations';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  decideIfCommandGate,
  runAutomationIfCommand,
  type RunIfCommandProcess,
} from '@canopy/core-runtime/node/automation/if-command';
import {
  isUnattendedScheduledRun,
  liveNonDaemonPeers,
  missedOccurrenceRuns,
  triggerForScheduledOccurrence,
  workflowRunOutcome,
  type OccurrenceActivity,
  type ScheduleCustodyPeer,
} from '@canopy/core-runtime/node/automation/occurrences';
import { hostUnavailableSkip } from '@canopy/core-runtime/node/automation/host-unavailable-skip';
import {
  commitStoredState,
  storedActivities,
  type AutomationUnattendedRunner,
  type StoredActivity,
  type UnattendedDueAnswer,
} from '@canopy/core-runtime/node/automation/scheduler';
import {
  applyRunEnd,
  notLiveEnd,
  staleRunCandidates,
} from '@canopy/core-runtime/node/automation/settlement';
import {
  detachedDecisionNeeded,
  detachedDueOutcome,
  unsupportedRunHolds,
  type DetachedDueInputs,
} from '@canopy/core-runtime/node/automation/supported-kind';
import { pipelineWithoutAppRefusal } from '@canopy/core-runtime/node/pipeline';
import type { DaemonConditionRunPlace } from './automation-condition';
import type { DaemonScheduleSupport } from './automation-unattended-launch';
import type {
  DaemonUnattendedPipelinePort,
  DaemonUnattendedStart,
} from './pipelines';

const START_ERROR_MAX_LENGTH = 2_000;
const AGENT_STEPS_RECHECK_MS = 5 * 60_000;
const CONDITION_REFUSED =
  "The If Command didn't run because the workflow changed, the app opened or a setting couldn't be confirmed.";
const CONDITION_INTERRUPTED =
  "The background service didn't finish running this If Command, so the workflow didn't start. The command isn't run again for this time.";
const START_INTERRUPTED =
  'The background service stopped after the If Command passed and before the workflow started.';
const APP_OPENED =
  "The app opened while the If Command was running, so the workflow didn't start.";
const ANSWER_UNSAVED =
  "Couldn't save the If Command's result, so the workflow didn't start.";
const APP_ONLY_STEP =
  'This workflow has a step that only works while the app is open. Keep the app open when this is due.';
const SKIP_REASONS: Partial<Record<DaemonScheduleUnsupportedReason, string>> = {
  bundled_action:
    "The background service couldn't find or check an action this workflow uses, so it didn't start. Check the action's name. If it's a built-in action, install the service again.",
  host_steps: APP_ONLY_STEP,
  model_steps:
    'This workflow has a step that uses a model, which only works while the app is open. Keep the app open when this is due.',
  child_workflow:
    'This workflow runs another workflow in a way that only works while the app is open: next to a step that uses a model, in another folder or project, or from a schedule that a paired device made. Keep the app open when this is due.',
  organization:
    'This schedule belongs to an organization, so it only runs while the app is open.',
};
const WITHOUT_APP_REASONS: Record<
  WorkerPipelineWithoutAppRefusalReason,
  string
> = {
  steps: APP_ONLY_STEP,
  custody: APP_ONLY_STEP,
  tracked_plan: APP_ONLY_STEP,
  owner:
    "Couldn't confirm that every project this workflow uses is yours, so it didn't start.",
  membership_pending:
    "Couldn't check who owns a project this workflow uses, so it didn't start.",
  app_connected:
    "The app opened before this workflow started, so it didn't start.",
};

export interface UnattendedWorkEntry {
  readonly createdAt: string;
}

export interface UnattendedCondition extends DaemonConditionRunPlace {
  readonly command: string;
}

export interface UnattendedConditions {
  readonly process: (condition: UnattendedCondition) => RunIfCommandProcess;
  readonly envPrefixes: readonly string[];
  readonly onPresenceChange: (listener: () => void) => () => void;
}

export interface UnattendedLaunch extends DaemonUnattendedStart {
  readonly condition?: UnattendedCondition;
  readonly target?: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  };
  readonly workEntry?: UnattendedWorkEntry;
}

export type UnattendedChatTurn = 'ended' | 'live' | 'unknown';

export interface UnattendedPassReads {
  readonly rollbackHeld: DetachedDueInputs['rollbackHeld'];
  readonly openInstalls: DetachedDueInputs['openInstalls'];
}

export interface UnattendedScheduleLauncher {
  peers(): Promise<readonly ScheduleCustodyPeer[] | null>;
  passReads(
    activities: readonly StoredActivity[],
    complete: boolean,
    signal: AbortSignal,
  ): Promise<UnattendedPassReads>;
  chatTurn(target: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }): Promise<UnattendedChatTurn>;
  support(
    activity: StoredActivity,
    activities: readonly StoredActivity[],
    runs: readonly CoreAutomationRunRecord[],
    now: Date,
    signal: AbortSignal,
  ): Promise<DaemonScheduleSupport>;
  admitted(
    launch: UnattendedLaunch,
    activityId: string,
    activities: readonly StoredActivity[],
    complete: boolean,
    detached: () => boolean,
    signal: AbortSignal,
  ): Promise<boolean>;
}

type Store = Parameters<AutomationUnattendedRunner['settle']>[0];

function rowId(row: unknown): string | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const id: unknown = Reflect.get(row, 'id');
  return typeof id === 'string' ? id : undefined;
}

function storedRuns(rows: readonly unknown[]): CoreAutomationRunRecord[] {
  return rows.flatMap((row) => {
    const parsed = StoredAutomationRunSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

function scheduleOccurrence(
  activity: StoredActivity,
): (OccurrenceActivity & { id: string; name: string }) | null {
  const { schedule } = activity;
  if (typeof schedule !== 'object' || schedule === null) return null;
  const kind: unknown = Reflect.get(schedule, 'kind');
  const expression: unknown = Reflect.get(schedule, 'expression');
  const name = typeof activity.name === 'string' ? activity.name : activity.id;
  if (kind === 'cron' && typeof expression === 'string')
    return { id: activity.id, name, schedule: { kind, expression } };
  if (kind === 'one_time') return { id: activity.id, name, schedule: { kind } };
  return null;
}

export function endedRun(
  run: CoreAutomationRunRecord,
  status: 'success' | 'failure' | 'canceled' | 'skipped',
  error: string | undefined,
  now: number,
): CoreAutomationRunRecord {
  const end: CoreAutomationRunRecord = {
    ...run,
    status,
    completedAt: new Date(now).toISOString(),
    durationMs: Math.max(0, now - Date.parse(run.startedAt)) || 0,
    ...(error !== undefined && { error }),
  };
  delete end.cancellable;
  return end;
}

function neverStarted(
  run: CoreAutomationRunRecord,
  status: 'failure' | 'skipped',
  error: string,
  now: number,
): CoreAutomationRunRecord {
  const end = endedRun(run, status, error, now);
  delete end.result;
  return end;
}

function interruptedCondition(
  run: CoreAutomationRunRecord,
): string | undefined {
  if (run.cancellable === undefined) return undefined;
  return run.cancellable ? CONDITION_INTERRUPTED : START_INTERRUPTED;
}

function withConditionOutput(
  launch: UnattendedLaunch,
  output: string | undefined,
): UnattendedLaunch {
  const { initiator } = launch.pipelineLaunch;
  if (
    output === undefined ||
    typeof initiator !== 'object' ||
    initiator === null ||
    Array.isArray(initiator)
  )
    return launch;
  return {
    ...launch,
    pipelineLaunch: {
      ...launch.pipelineLaunch,
      initiator: { ...initiator, ifCommandOutput: output },
    },
  };
}

function savedElsewhere(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.automation.revisionChanged'
  );
}

export function startError(error: unknown): string {
  const refusal = pipelineWithoutAppRefusal(error);
  if (refusal) return refusal.detail ?? WITHOUT_APP_REASONS[refusal.reason];
  const message =
    error instanceof Error && error.message.trim() !== ''
      ? error.message
      : "The workflow couldn't start.";
  return message.slice(0, START_ERROR_MAX_LENGTH);
}

function longestDueFirst(
  activities: readonly StoredActivity[],
): StoredActivity[] {
  const dueAt = ({ nextRunAt }: StoredActivity): number =>
    (typeof nextRunAt === 'string' && Date.parse(nextRunAt)) ||
    Number.MAX_SAFE_INTEGER;
  return [...activities].sort((left, right) => dueAt(left) - dueAt(right));
}

function waitsForPlace(
  { workflowLimitWait: wait }: StoredActivity,
  scheduledFor: string,
): boolean {
  return (
    typeof wait === 'object' &&
    wait !== null &&
    Reflect.get(wait, 'scheduledFor') === scheduledFor
  );
}

export function createUnattendedScheduleRunner(options: {
  readonly launcher?: UnattendedScheduleLauncher;
  readonly pipelines: DaemonUnattendedPipelinePort;
  readonly conditions?: UnattendedConditions;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}): AutomationUnattendedRunner {
  const now = options.now ?? Date.now;
  const warn = (what: string, error: unknown): void =>
    options.warn?.(
      `${what}: ${error instanceof Error ? error.name : typeof error}`,
    );
  let sweptThrough: number | undefined;
  const refusedUntil = new Map<string, number>();
  const settleOne = async (
    store: Store,
    run: CoreAutomationRunRecord,
    signal: AbortSignal,
  ): Promise<void> => {
    const stored = await options.pipelines.state(run.id);
    const interrupted = stored ? undefined : interruptedCondition(run);
    if (interrupted !== undefined) {
      await store.settle(
        { run: neverStarted(run, 'failure', interrupted, now()) },
        signal,
      );
      return;
    }
    const outcome = workflowRunOutcome(stored?.status ?? 'missing');
    if (!outcome) return;
    const endedAt = Date.parse(stored?.completedAt ?? '');
    await store.settle(
      {
        run: endedRun(
          run,
          outcome.status,
          outcome.error,
          Number.isFinite(endedAt) ? endedAt : now(),
        ),
      },
      signal,
    );
  };
  const end = async (
    store: Store,
    run: CoreAutomationRunRecord,
    signal: AbortSignal,
  ): Promise<void> => {
    await store
      .settle({ run }, signal)
      .catch((error: unknown) => warn('Refused run settlement failed', error));
  };
  const variableNames = (suffix: string): ReadonlySet<string> =>
    new Set(
      automationIfCommandIdempotencyVarNames(
        (options.conditions?.envPrefixes ?? []).map(
          (prefix) => `${prefix}_${suffix}`,
        ),
        suffix,
      ),
    );
  const savePass = async (
    store: Store,
    passed: CoreAutomationRunRecord,
    signal: AbortSignal,
  ): Promise<'saved' | 'duplicate' | 'gone'> => {
    const { id, activityId, idempotencyKey: key } = passed;
    for (;;) {
      const { revision, state } = await store.get(signal);
      const rows: readonly unknown[] = state?.recentRuns ?? [];
      const runs = storedRuns(rows);
      if (!state || runs.find((run) => run.id === id)?.status !== 'running')
        return 'gone';
      if (
        key !== undefined &&
        runs.some(
          (run) =>
            run.id !== id &&
            isIdempotencyScopeMatch(
              { activityId, key, scope: passed.idempotencyScope ?? 'self' },
              run,
            ),
        )
      )
        return 'duplicate';
      try {
        await commitStoredState(
          store,
          revision,
          state,
          {
            activities: state.activities,
            recentRuns: rows.map((row) => (rowId(row) === id ? passed : row)),
          },
          signal,
        );
        return 'saved';
      } catch (error) {
        if (!savedElsewhere(error)) throw error;
      }
    }
  };
  const passCondition = async (
    store: Store,
    run: CoreAutomationRunRecord,
    condition: UnattendedCondition,
    recheck: () => Promise<boolean>,
    detached: () => boolean,
    signal: AbortSignal,
  ): Promise<CoreAutomationRunRecord | null> => {
    const { conditions } = options;
    if (!conditions || !(await recheck())) {
      signal.throwIfAborted();
      await end(
        store,
        neverStarted(run, 'failure', CONDITION_REFUSED, now()),
        signal,
      );
      return null;
    }
    const opened = new AbortController();
    const stopIfOpened = (): void => {
      if (!detached()) opened.abort();
    };
    const stopWatching = conditions.onPresenceChange(stopIfOpened);
    let result: Awaited<ReturnType<typeof runAutomationIfCommand>>;
    try {
      stopIfOpened();
      result = await runAutomationIfCommand({
        command: condition.command,
        runProcess: conditions.process(condition),
        signal: AbortSignal.any([signal, opened.signal]),
      });
    } finally {
      stopWatching();
    }
    signal.throwIfAborted();
    const ifCommandOutput = truncateIfCommandOutput(result.stdout);
    const ifCommandError = truncateIfCommandOutput(result.stderr);
    const outputs = {
      ...(ifCommandOutput !== undefined && { ifCommandOutput }),
      ...(ifCommandError !== undefined && { ifCommandError }),
    };
    const decision = decideIfCommandGate(result);
    if (decision.kind === 'skip') {
      await end(
        store,
        {
          ...neverStarted(run, 'skipped', decision.message, now()),
          ...outputs,
          skipReason: 'if_command_exit',
        },
        signal,
      );
      return null;
    }
    if (decision.kind === 'fail' || !detached()) {
      const error =
        decision.kind === 'fail' && !opened.signal.aborted
          ? decision.message
          : APP_OPENED;
      await end(
        store,
        {
          ...neverStarted(
            run,
            'failure',
            error.slice(0, START_ERROR_MAX_LENGTH),
            now(),
          ),
          ...outputs,
        },
        signal,
      );
      return null;
    }
    const parsed = parseIfCommandOutput(decision.output, {
      key: variableNames(AUTOMATION_IF_CMD_IDEMPOTENCY_KEY_SUFFIX),
      scope: variableNames(AUTOMATION_IF_CMD_IDEMPOTENCY_SCOPE_SUFFIX),
    });
    const { idempotencyKey, idempotencyScope } = parsed;
    const output = truncateIfCommandOutput(parsed.output);
    const seen = {
      ...(output !== undefined && { ifCommandOutput: output }),
      ...(ifCommandError !== undefined && { ifCommandError }),
    };
    const passed: CoreAutomationRunRecord = {
      ...run,
      ...seen,
      cancellable: false,
      ...(idempotencyKey !== undefined && { idempotencyKey, idempotencyScope }),
    };
    let saved: Awaited<ReturnType<typeof savePass>> | 'unsaved';
    try {
      saved = await savePass(store, passed, signal);
    } catch (error) {
      signal.throwIfAborted();
      warn('Condition result save failed', error);
      saved = 'unsaved';
    }
    if (saved === 'gone') return null;
    if (saved === 'duplicate') {
      await end(
        store,
        {
          ...neverStarted(
            run,
            'skipped',
            ifCommandKeyUsedMessage(idempotencyKey ?? ''),
            now(),
          ),
          ...seen,
          skipReason: 'idempotency',
        },
        signal,
      );
      return null;
    }
    if (saved === 'unsaved') {
      await end(
        store,
        { ...neverStarted(run, 'failure', ANSWER_UNSAVED, now()), ...seen },
        signal,
      );
      return null;
    }
    await store
      .append(passed, signal)
      .catch((error: unknown) => warn('Run archive failed', error));
    return passed;
  };
  const passWith = (
    places: Map<string, () => void>,
  ): AutomationUnattendedRunner => ({
    async runDue(
      store,
      { revision, state },
      at,
      signal,
      detached,
      detachedSince,
    ): Promise<UnattendedDueAnswer> {
      const { launcher } = options;
      if (!launcher) return 'unowned';
      const runs = storedRuns(state.recentRuns);
      const when = new Date(at);
      const activities = storedActivities(state);
      const needed = new Set(
        activities.map((activity) =>
          detachedDecisionNeeded(activity, runs, when),
        ),
      );
      if (!needed.has('due') && !needed.has('save')) return 'done';
      const held = async (): Promise<boolean> =>
        liveNonDaemonPeers(await launcher.peers()).length > 0;
      if (await held()) return 'done';
      const anyDue = needed.has('due');
      const reads: UnattendedPassReads = anyDue
        ? await launcher.passReads(
            activities,
            activities.length === state.activities.length,
            signal,
          )
        : { rollbackHeld: () => true, openInstalls: null };
      const turns = new Map<string, UnattendedChatTurn>();
      for (const run of anyDue
        ? staleRunCandidates(state.recentRuns, detachedSince)
        : []) {
        const { workspaceId, worktreeId, chatId } = run.target ?? {};
        if (
          !automationRunHoldsActivity(run) ||
          workspaceId === undefined ||
          worktreeId === undefined ||
          chatId === undefined
        )
          continue;
        turns.set(
          run.id,
          await launcher
            .chatTurn({ workspaceId, worktreeId, chatId })
            .catch((): UnattendedChatTurn => 'unknown'),
        );
      }
      const inputs: DetachedDueInputs = {
        peers: [],
        ...reads,
        turn: (run) => turns.get(run.id) ?? 'unknown',
        detachedSince,
      };
      const changed = new Map<string, StoredActivity>();
      const skips: CoreAutomationRunRecord[] = [];
      const ends: CoreAutomationRunRecord[] = [];
      let full = false;
      const starts: {
        run: CoreAutomationRunRecord;
        launch: UnattendedLaunch;
        missed: CoreAutomationRunRecord[];
      }[] = [];
      for (const activity of longestDueFirst(activities)) {
        const outcome = detachedDueOutcome(activity, runs, when, inputs);
        if (outcome.kind === 'hold') continue;
        if (outcome.kind === 'end') {
          ends.push(...outcome.runs);
          continue;
        }
        if (outcome.kind !== 'run') {
          if (outcome.patch) changed.set(activity.id, outcome.patch);
          continue;
        }
        const manualStartUnderWay = runs.some(
          (run) =>
            run.activityId === activity.id &&
            options.pipelines.startReserved(run.id),
        );
        if (manualStartUnderWay) continue;
        const { due, advanced, scheduledFor } = outcome;
        let support: DaemonScheduleSupport;
        try {
          support = await launcher.support(due, activities, runs, when, signal);
        } catch (error) {
          signal.throwIfAborted();
          warn('Unattended schedule check failed', error);
          support = {
            due: true,
            scheduledFor,
            supported: false,
            reason: 'unreadable',
          };
        }
        if (!support.due || support.scheduledFor !== scheduledFor) continue;
        if (
          support.supported &&
          support.launch.pipelineLaunch.ownerBound === true
        ) {
          const { launch } = support;
          const { executionId } = launch.params;
          if ((refusedUntil.get(executionId) ?? 0) > now()) continue;
          refusedUntil.delete(executionId);
          const refusal = await options.pipelines.refusal(launch, signal);
          signal.throwIfAborted();
          if (refusal?.kind === 'agent_steps') {
            if (unsupportedRunHolds(due))
              refusedUntil.set(executionId, now() + AGENT_STEPS_RECHECK_MS);
            support = {
              due: true,
              scheduledFor,
              supported: false,
              reason: 'model_steps',
              error: refusal.message,
            };
          } else if (refusal) {
            if (refusal.reason === 'app_connected') continue;
            support = {
              due: true,
              scheduledFor,
              supported: false,
              reason: 'host_steps',
              error: refusal.detail ?? WITHOUT_APP_REASONS[refusal.reason],
            };
          }
        }
        if (!support.supported) {
          if (!support.refused && unsupportedRunHolds(due)) continue;
          const skip = hostUnavailableSkip(
            due,
            state.recentRuns,
            at,
            support.error ?? SKIP_REASONS[support.reason],
          );
          if (!skip) continue;
          if (support.refused && skip.run) {
            const failed = { ...skip.run, status: 'failure' as const };
            changed.set(
              activity.id,
              applyRunEnd(skip.activity, failed, undefined, at),
            );
            skips.push(failed);
            continue;
          }
          changed.set(activity.id, skip.activity);
          if (skip.run) skips.push(skip.run);
          continue;
        }
        const occurrence = scheduleOccurrence(due);
        if (!occurrence) continue;
        const { launch } = support;
        const id = launch.params.executionId;
        const leavePlace = full
          ? null
          : await options.pipelines.reservePlace(id);
        if (!leavePlace) {
          full = true;
          if (!waitsForPlace(due, scheduledFor))
            changed.set(activity.id, {
              ...due,
              workflowLimitWait: { scheduledFor, since: when.toISOString() },
            });
          continue;
        }
        places.set(id, leavePlace);
        changed.set(activity.id, advanced);
        const target = launch.target;
        starts.push({
          run: {
            id,
            activityId: activity.id,
            activityName: occurrence.name,
            scheduledFor,
            manual: false,
            trigger: triggerForScheduledOccurrence(
              occurrence,
              scheduledFor,
              when,
            ),
            executionLocation: 'local',
            status: 'running',
            startedAt: when.toISOString(),
            ...(launch.condition && { cancellable: true }),
            ...(target && { target: { ...target } }),
            result: {
              ...(target && {
                projectId: target.workspaceId,
                worktreeId: target.worktreeId,
              }),
              pipelineExecutionId: id,
            },
          },
          launch,
          missed:
            Date.parse(scheduledFor) < at
              ? missedOccurrenceRuns(occurrence, scheduledFor, when, target)
              : [],
        });
      }
      if (ends.length === 0 && changed.size === 0) return 'done';
      if (await held()) return 'done';
      if (!detached()) return 'attached';
      if (ends.length > 0) {
        for (const run of ends)
          await store.settle({ run: notLiveEnd(run, now()) }, signal);
        return 'again';
      }
      for (const run of skips) await store.append(run, signal);
      await commitStoredState(
        store,
        revision,
        state,
        {
          activities: state.activities.map((row) => {
            const id = rowId(row);
            return (id !== undefined && changed.get(id)) || row;
          }),
          recentRuns: [
            ...starts.map(({ run }) => run),
            ...skips,
            ...state.recentRuns,
          ],
        },
        signal,
      );
      for (const { run } of starts)
        await store
          .append(run, signal)
          .catch((error: unknown) => warn('Run archive failed', error));
      for (const { missed } of starts)
        for (const row of missed)
          await store
            .append(row, signal)
            .catch((error: unknown) =>
              warn('Missed run archive failed', error),
            );
      const begin = async ({
        run: recorded,
        launch,
      }: (typeof starts)[number]): Promise<void> => {
        const recheck = async (): Promise<boolean> => {
          try {
            const { state: fresh } = await store.get(signal);
            if (!fresh) return false;
            const current = storedActivities(fresh);
            return await launcher.admitted(
              launch,
              recorded.activityId,
              current,
              current.length === fresh.activities.length,
              detached,
              signal,
            );
          } catch (error) {
            warn('Unattended start admission failed', error);
            return false;
          }
        };
        const checked = launch.condition
          ? await passCondition(
              store,
              recorded,
              launch.condition,
              recheck,
              detached,
              signal,
            )
          : recorded;
        if (!checked) return;
        try {
          await options.pipelines.start(
            withConditionOutput(launch, checked.ifCommandOutput),
            signal,
            recheck,
          );
        } catch (error) {
          signal.throwIfAborted();
          let saved: Awaited<ReturnType<typeof options.pipelines.state>>;
          try {
            saved = await options.pipelines.state(checked.id);
          } catch (readError) {
            warn('Refused run state read failed', readError);
            return;
          }
          if (saved) return;
          await end(
            store,
            launch.condition
              ? neverStarted(checked, 'failure', startError(error), now())
              : endedRun(checked, 'failure', startError(error), now()),
            signal,
          );
        }
      };
      for (const start of starts)
        if (!start.launch.condition)
          await begin(start).finally(places.get(start.run.id));
      const checks = await Promise.allSettled(
        starts
          .filter(({ launch }) => launch.condition)
          .map((start) => begin(start).finally(places.get(start.run.id))),
      );
      signal.throwIfAborted();
      for (const check of checks)
        if (check.status === 'rejected')
          warn('Unattended condition check failed', check.reason);
      return 'done';
    },

    async settle(store, signal): Promise<void> {
      const { state } = await store.get(signal);
      if (!state) return;
      const running = storedRuns(state.recentRuns).filter(
        (run) => run.status === 'running' && isUnattendedScheduledRun(run),
      );
      const waiting = running.filter(
        ({ id }) => !options.pipelines.startReserved(id),
      );
      const sweepsEveryRun = waiting.length === running.length;
      const lost = options.pipelines.hostsLost();
      if (sweptThrough !== lost) {
        try {
          const failures =
            waiting.length > 0
              ? (await options.pipelines.sweep(waiting.map(({ id }) => id)))
                  .failureCount
              : 0;
          if (failures === 0) {
            if (sweepsEveryRun) sweptThrough = lost;
          } else
            options.warn?.(
              `Unattended run recovery failed for ${failures} runs; retrying next pass.`,
            );
        } catch (error) {
          warn('Unattended run recovery failed', error);
        }
      }
      const occurredAt = (run: CoreAutomationRunRecord): number =>
        Date.parse(run.scheduledFor ?? '') || Date.parse(run.startedAt) || 0;
      const oldestFirst = [...waiting]
        .reverse()
        .sort((a, b) => occurredAt(a) - occurredAt(b));
      for (const run of oldestFirst) {
        try {
          await settleOne(store, run, signal);
        } catch (error) {
          signal.throwIfAborted();
          warn('Unattended run settlement failed', error);
        }
      }
    },
  });
  return {
    async runDue(...pass): Promise<UnattendedDueAnswer> {
      const places = new Map<string, () => void>();
      try {
        return await passWith(places).runDue(...pass);
      } finally {
        for (const leavePlace of places.values()) leavePlace();
      }
    },
    settle: (store, signal) => passWith(new Map()).settle(store, signal),
  };
}
