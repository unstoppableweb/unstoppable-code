import { randomUUID } from 'node:crypto';

import {
  InitiatedWorkHookOriginContextSchema,
  isHookKeyPaused,
  isTerminalOperationStatus,
  type CoreHookRunResult,
  type CoreHookRunStopParams,
  type CoreHookRunTarget,
  type InitiatedWorkGate,
  type InitiatedWorkHookOriginContext,
  type InitiatedWorkRunResult,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../../runtime/errors';
import {
  OperationRecoveryUnavailableError,
  type OperationRecovery,
  type OperationServicePort,
} from '../operations/service';
import type { DaemonHookStartsApp } from './daemon-hook-queue';
import type {
  DaemonHookEnvironment,
  DaemonHookRunsService,
} from './daemon-hook-runs';
import {
  InitiatedWorkEngine,
  type InitiatedWorkAcceptance,
  type InitiatedWorkRequest,
  type InitiatedWorkResumption,
} from './engine';
import {
  HOOK_PAUSED_MESSAGE,
  HOOK_PAUSE_UNKNOWN_MESSAGE,
  HookFiring,
  hookTargetKey,
  recordedHookPause,
  type HookActionRef,
  type HookProjectOwner,
} from './hook-firing';

export interface DaemonHookStartLocation {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly target: InitiatedWorkHookOriginContext['target'];
  readonly repoId?: string;
  readonly triggerName: string;
}

export interface DaemonHookStartAction extends HookActionRef {
  readonly needsApp: boolean;
}

export interface DaemonHookStartsPorts {
  readonly localAuthorityId: string;
  readonly appGone: () => Promise<boolean>;
  readonly held: (workspaceId: string, worktreeId: string) => Promise<boolean>;
  readonly pausedHookKeys: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<ReadonlySet<string> | null>;
  readonly projectOwner: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<HookProjectOwner>;
  readonly actions: (
    location: DaemonHookStartLocation,
  ) => Promise<readonly DaemonHookStartAction[]>;
  readonly settlePullRequest: (
    location: DaemonHookStartLocation,
  ) => Promise<void>;
  readonly trackedPullRequest: (
    location: DaemonHookStartLocation,
  ) => Promise<{ repository: string; number: number } | null>;
  readonly childEnvironment: (
    location: DaemonHookStartLocation,
    signal: AbortSignal,
  ) => Promise<DaemonHookEnvironment>;
  readonly timeoutSeconds: () => Promise<number>;
}

export interface DaemonHookStartsRetry {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly totalMs: number;
}

export interface DaemonHookStartsOptions {
  readonly operations: OperationServicePort;
  readonly runs: Pick<DaemonHookRunsService, 'startOwned' | 'history'>;
  readonly app: DaemonHookStartsApp;
  readonly ports: DaemonHookStartsPorts;
  readonly onError: (error: unknown, context: string) => void;
  readonly retry?: DaemonHookStartsRetry;
}

export interface DaemonHookStarts {
  readonly firing: Pick<HookFiring, 'acceptOccurrence'>;
  ownsStarts(): Promise<boolean>;
  hasRuns(workspaceId: string, worktreeId: string): boolean;
  recover(): Promise<void>;
  cancel(params: CoreHookRunStopParams): Promise<void>;
  shutdown(): Promise<void>;
}

interface Refusal {
  readonly gate: InitiatedWorkGate;
  readonly message: string;
}

type Admission = Refusal | DaemonHookEnvironment;

const RETRY: DaemonHookStartsRetry = {
  initialMs: 1_000,
  maxMs: 60_000,
  totalMs: 30 * 60_000,
};
const REQUESTED_BY = 'core-daemon';
const WORKTREE_GONE = 'This worktree no longer exists.';
const NOT_CONFIGURED = 'This hook is no longer configured.';
const NOT_TRACKED = 'This pull request is no longer tracked.';
const OTHER_PULL_REQUEST =
  'This worktree now tracks another pull request than the one this hook fired for.';
const UNKNOWN_PULL_REQUEST =
  'The pull request this hook was run for is not known, so it was not run again.';
const STOPPING = 'The background service is stopping.';
const APP_KEEPS_HOOKS =
  'The desktop app starts the hooks of this pull request.';

const refusedStart = (message: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
  });

const isAccessRefusal = (error: unknown): error is CanopyOperationError =>
  error instanceof CanopyOperationError &&
  error.payload.kind === 'permission_denied';

type Execution = Pick<
  InitiatedWorkRequest<CoreHookRunResult>,
  'gates' | 'client' | 'beginsItself' | 'execute'
>;

function contextOf(operation: OperationRecord): InitiatedWorkHookOriginContext {
  return InitiatedWorkHookOriginContextSchema.parse(operation.origin.context);
}

function locate(operation: OperationRecord): DaemonHookStartLocation {
  const { triggerName, target, repoId } = contextOf(operation);
  const { workspaceId, worktreeId } = operation.scope;
  if (workspaceId === undefined || worktreeId === undefined)
    throw new Error('A hook run names no worktree.');
  return {
    workspaceId,
    worktreeId,
    target,
    ...(repoId !== undefined && { repoId }),
    triggerName,
  };
}

function targetKeyOf(operation: OperationRecord): string {
  const location = locate(operation);
  return hookTargetKey(location.workspaceId, location.worktreeId, location);
}

function runTarget(location: DaemonHookStartLocation): CoreHookRunTarget {
  const { workspaceId, worktreeId, target, repoId } = location;
  if (target !== 'workspace-repo')
    return { kind: target, workspaceId, worktreeId };
  if (repoId === undefined)
    throw new Error('A workspace repository hook names no repository.');
  return { kind: target, workspaceId, worktreeId, repoId };
}

function runResult(
  result: Omit<CoreHookRunResult, 'output'>,
): InitiatedWorkRunResult {
  return {
    status: result.timedOut
      ? 'timedOut'
      : result.success
        ? 'succeeded'
        : result.stopped
          ? 'stopped'
          : 'failed',
    exitCode: result.exitCode,
    durationMs: Math.max(0, Math.round(result.durationMs)),
  };
}

export function createDaemonHookStarts(
  options: DaemonHookStartsOptions,
): DaemonHookStarts {
  const { operations, runs, app, ports, onError } = options;
  const retry = options.retry ?? RETRY;
  const lifetime = new AbortController();
  const engine = new InitiatedWorkEngine({
    operations,
    daemonOwned: true,
    recoverableOrigins: ['hook'],
    onError,
  });
  const hookFiring = new HookFiring({
    engine,
    host: {
      pausedHookKeys: async (
        workspaceId,
        worktreeId,
      ): Promise<ReadonlySet<string>> =>
        (await ports.pausedHookKeys(workspaceId, worktreeId)) ?? new Set(),
      assertNotSplitLocked: (): void => undefined,
      assertStartAllowed: (): void => undefined,
      projectOwner: ports.projectOwner,
      localAuthorityId: ports.localAuthorityId,
    },
  });

  const pause = (delayMs: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, delayMs);
      timer.unref();
      signal.addEventListener('abort', done, { once: true });
    });

  const throwIfStopped = (signal: AbortSignal): void => {
    if (lifetime.signal.aborted)
      throw new OperationRecoveryUnavailableError(STOPPING);
    signal.throwIfAborted();
  };

  const isHeld = ({
    workspaceId,
    worktreeId,
  }: DaemonHookStartLocation): Promise<boolean> =>
    ports.held(workspaceId, worktreeId).catch((error: unknown) => {
      onError(error, 'hook-start-held');
      return true;
    });

  const untilFree = async (
    location: DaemonHookStartLocation,
    signal: AbortSignal,
  ): Promise<void> => {
    const stop = AbortSignal.any([signal, lifetime.signal]);
    for (let delay = retry.initialMs; ;) {
      throwIfStopped(signal);
      if (!(await isHeld(location))) return;
      await pause(delay, stop);
      delay = Math.min(delay * 2, retry.maxMs);
    }
  };

  const untilReadable = async <T>(
    signal: AbortSignal,
    attempt: () => Promise<T>,
    onRetry?: () => void,
  ): Promise<T> => {
    const deadline = Date.now() + retry.totalMs;
    const stop = AbortSignal.any([signal, lifetime.signal]);
    for (let delay = retry.initialMs; ;) {
      throwIfStopped(signal);
      try {
        return await attempt();
      } catch (error) {
        throwIfStopped(signal);
        if (Date.now() + delay > deadline) throw error;
        onError(error, 'hook-start-read');
        onRetry?.();
      }
      await pause(delay, stop);
      delay = Math.min(delay * 2, retry.maxMs);
    }
  };

  const refusalOf = async (
    operation: OperationRecord,
    signal: AbortSignal,
    onRetry?: () => void,
  ): Promise<Refusal | null> => {
    const context = contextOf(operation);
    const location = locate(operation);
    await untilFree(location, signal);
    const paused = await ports
      .pausedHookKeys(location.workspaceId, location.worktreeId)
      .catch((error: unknown) => {
        onError(error, 'hook-start-pause');
        return 'unknown' as const;
      });
    if (paused === null)
      return { gate: 'deletionFence', message: WORKTREE_GONE };
    if (recordedHookPause(context) === 'enforce') {
      if (paused === 'unknown')
        return { gate: 'pause', message: HOOK_PAUSE_UNKNOWN_MESSAGE };
      if (isHookKeyPaused(paused, operation.origin.sourceId))
        return { gate: 'pause', message: HOOK_PAUSED_MESSAGE };
    }
    const fired = context.pullRequest;
    if (!fired) return { gate: 'activePr', message: UNKNOWN_PULL_REQUEST };
    const tracked = await untilReadable(
      signal,
      () => ports.trackedPullRequest(location),
      onRetry,
    );
    if (!tracked) return { gate: 'activePr', message: NOT_TRACKED };
    return tracked.number === fired.number &&
      tracked.repository.toLowerCase() === fired.repository.toLowerCase()
      ? null
      : { gate: 'activePr', message: OTHER_PULL_REQUEST };
  };

  const environmentOf = async (
    location: DaemonHookStartLocation,
    signal: AbortSignal,
  ): Promise<Admission> => {
    try {
      return await ports.childEnvironment(
        location,
        AbortSignal.any([signal, lifetime.signal]),
      );
    } catch (error) {
      if (!isAccessRefusal(error)) throw error;
      return { gate: 'owner', message: error.message };
    }
  };

  const admission = async (
    operation: OperationRecord,
    signal: AbortSignal,
  ): Promise<Admission> => {
    const location = locate(operation);
    for (;;) {
      let retried = false;
      const onRetry = (): void => {
        retried = true;
      };
      const admitted =
        (await refusalOf(operation, signal, onRetry)) ??
        (await untilReadable(
          signal,
          () => environmentOf(location, signal),
          onRetry,
        ));
      if ('gate' in admitted) return admitted;
      if (!retried && !(await isHeld(location))) return admitted;
    }
  };

  const execute = async (
    operation: OperationRecord,
    control: Parameters<Execution['execute']>[0],
  ): ReturnType<Execution['execute']> => {
    const { operationId, signal } = control;
    const location = locate(operation);
    const { workspaceId, worktreeId, target, repoId, triggerName } = location;
    const runId = randomUUID();
    const timeoutSeconds = await untilReadable(signal, ports.timeoutSeconds);
    let refusal: Refusal | null = null;
    let ended = (): void => undefined;
    try {
      const { result, gate } = await runs.startOwned(
        {
          runId,
          target: runTarget(location),
          triggerName,
          timeoutSeconds,
          firing: { invocation: 'automatic', operationId, pullRequest: true },
          gateOutcome: true,
          _meta: { idempotencyKey: runId },
        },
        {
          signal,
          admit: async () => {
            const admitted = await admission(operation, signal);
            if ('gate' in admitted) {
              refusal = admitted;
              return { refused: admitted.message };
            }
            await control.begin();
            return admitted;
          },
          onStarted: () => {
            control.recordArtifact({ kind: 'runLog', id: runId });
            ended = app.runStarted({
              runOperationId: operationId,
              runId,
              hookKey: operation.origin.sourceId,
              triggerName,
              target,
              ...(repoId !== undefined && { repoId }),
              scope: { workspaceId, worktreeId },
            });
          },
        },
      );
      const refused = refusal as Refusal | null;
      if (refused)
        control.recordGate(refused.gate, 'skipped', {
          message: refused.message,
        });
      if (gate)
        control.recordGate('commandGate', gate.decision, {
          actionIndex: gate.actionIndex,
          ...(gate.message !== undefined && { message: gate.message }),
        });
      return { value: result, result: runResult(result) };
    } finally {
      ended();
    }
  };

  const prepare = async (
    operation: OperationRecord,
    signal: AbortSignal,
  ): Promise<InitiatedWorkResumption<CoreHookRunResult>> => {
    const location = locate(operation);
    await untilReadable(signal, () => ports.settlePullRequest(location));
    const refusal = await refusalOf(operation, signal);
    if (refusal && refusal.gate !== 'pause')
      return { status: 'invalidated', message: refusal.message };
    const actions = await untilReadable(signal, () => ports.actions(location));
    if (actions.length === 0)
      return { status: 'invalidated', message: NOT_CONFIGURED };
    const gates = await hookFiring.recoveredGates(operation, actions);
    return {
      status: 'resume',
      request: {
        gates,
        ...(actions.some(({ needsApp }) => needsApp) && {
          client: {
            attached: () => app.servesHookStarts(),
            whenAttached: (waiting) =>
              new Promise<void>((resolve) => {
                const check = (): void => {
                  if (!waiting.aborted && !app.servesHookStarts()) return;
                  stopListening();
                  waiting.removeEventListener('abort', check);
                  resolve();
                };
                const stopListening = app.onAttached(check);
                waiting.addEventListener('abort', check, { once: true });
                check();
              }),
          },
        }),
        beginsItself: true,
        execute: (control) => execute(operation, control),
      },
    };
  };

  const reconcile = async (
    operation: OperationRecord,
  ): Promise<OperationRecovery> => {
    const { workspaceId, worktreeId } = locate(operation);
    const {
      runs: [run],
    } = await runs.history({
      workspaceId,
      worktreeId,
      operationId: operation.operationId,
      maxLines: 0,
    });
    if (!run || run.status === 'running') return { status: 'lost' };
    const skipped = run.stoppedBy === 'commandGate';
    if (run.status === 'cancelled' && !skipped) return { status: 'cancelled' };
    return {
      status: 'completed',
      outcome: {
        disposition: skipped ? 'skipped' : 'ran',
        gates: [],
        artifacts: [{ kind: 'runLog', id: run.runId }],
        result: runResult({
          success: run.status === 'success',
          stopped: skipped,
          exitCode: run.exitCode,
          timedOut: run.timedOut,
          durationMs: run.durationMs,
        }),
      },
    };
  };

  engine.registerResumer('hook', {
    targetKey: targetKeyOf,
    resume: prepare,
    reconcile,
  });

  const runAccepted = async (operationId: string): Promise<void> => {
    const operation = await operations.get(operationId);
    if (!operation) throw new Error('An accepted hook run is not recorded.');
    const ended = new AbortController();
    const unsubscribe = operations.subscribe((event) => {
      if (
        event.operation.operationId === operationId &&
        isTerminalOperationStatus(event.operation.status)
      )
        ended.abort();
    });
    const { origin, owner, scope } = operation;
    const run = (execution: Execution): Promise<unknown> =>
      engine.runAccepted(operationId, {
        origin,
        owner,
        scope,
        targetKey: targetKeyOf(operation),
        ...execution,
      });
    const refuse = (message: string): Promise<unknown> =>
      run({
        gates: [
          {
            gate: 'activePr',
            check: () => ({
              decision: 'refused',
              failure: {
                kind: 'failed_precondition',
                message,
                retry: { kind: 'never' },
              },
            }),
          },
        ],
        execute: () => Promise.reject(new Error(message)),
      });
    try {
      let prepared: InitiatedWorkResumption<CoreHookRunResult>;
      try {
        prepared = await prepare(operation, ended.signal);
      } catch (error) {
        if (lifetime.signal.aborted) return;
        if (!ended.signal.aborted) onError(error, 'hook-start-prepare');
        await refuse(
          error instanceof Error && error.message.length > 0
            ? error.message
            : 'This hook could not be checked, so it was not run.',
        );
        return;
      }
      if (prepared.status === 'invalidated') await refuse(prepared.message);
      else await run(prepared.request);
    } finally {
      unsubscribe();
    }
  };

  const ownsStarts = (): Promise<boolean> =>
    app.attached()
      ? Promise.resolve(app.servesHookStarts())
      : ports.appGone().catch((error: unknown) => {
          onError(error, 'hook-start-owner');
          return false;
        });

  return {
    ownsStarts,
    firing: {
      acceptOccurrence: async (input): Promise<InitiatedWorkAcceptance[]> => {
        if (!(await ownsStarts())) throw refusedStart(APP_KEEPS_HOOKS);
        const acceptances = await hookFiring.acceptOccurrence({
          ...input,
          beforeSubmit: () => {
            input.beforeSubmit?.();
            if (lifetime.signal.aborted) throw refusedStart(STOPPING);
            if (app.attached() && !app.servesHookStarts())
              throw refusedStart(APP_KEEPS_HOOKS);
          },
        });
        for (const acceptance of acceptances)
          if (acceptance.status === 'accepted')
            void runAccepted(acceptance.operationId).catch((error: unknown) =>
              onError(error, 'hook-start'),
            );
        return acceptances;
      },
    },
    hasRuns: (workspaceId, worktreeId) =>
      engine
        .liveRuns()
        .some(
          ({ scope }) =>
            scope.workspaceId === workspaceId &&
            scope.worktreeId === worktreeId,
        ),
    recover: async () => {
      await operations.ready();
    },
    cancel: (params) =>
      engine.cancelWhere(
        ({ scope, origin }) =>
          scope.workspaceId === params.workspaceId &&
          scope.worktreeId === params.worktreeId &&
          (params.hookKey === undefined ||
            origin.sourceId === params.hookKey) &&
          (params.repoId === undefined || scope.repoId === params.repoId),
        { reason: 'This hook was stopped.', requestedBy: REQUESTED_BY },
      ),
    shutdown: async () => {
      if (lifetime.signal.aborted) return;
      engine.stopStarting();
      lifetime.abort();
      await engine.cancelWhere(({ started }) => started, {
        reason: STOPPING,
        requestedBy: REQUESTED_BY,
      });
    },
  };
}
