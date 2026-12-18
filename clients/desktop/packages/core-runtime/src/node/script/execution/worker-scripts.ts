import {
  redeemExecutionSecrets,
  type ExecutionSecretSource,
  type RedeemedExecutionSecrets,
} from '../../execution-secrets';
import type {
  CanopyHostExecution,
  CanopyInstructionHandler,
  CanopyQueryHandler,
  WorkerScriptContext,
  WorkerScriptExecuteParams,
  WorkerScriptExecuteResult,
  WorkerScriptExecutionCancelParams,
  WorkerScriptExecutionCancelResult,
  WorkerScriptExecutionClearParams,
  WorkerScriptExecutionClearResult,
  WorkerScriptExecutionStopParams,
  WorkerScriptExecutionStopResult,
  WorkerScriptExecutionGroupMembersParams,
  WorkerScriptExecutionGroupMembersResult,
  WorkerScriptExecutionGetParams,
  WorkerScriptExecutionGetResult,
  WorkerScriptExecutionListParams,
  WorkerScriptExecutionListResult,
  WorkerScriptScope,
} from '@canopy/protocol/canopy-core';
import {
  canopyErrorDiagnostic,
  WORKER_SCRIPT_GROUP_MAX_MEMBERS,
} from '@canopy/protocol/canopy-core';
import { SCRIPT_RUN_MARKER_ENV } from './script-run-stop';

import { KeyedOutcomes } from '../../operations/keyed-outcomes';

import {
  CanopyOperationError,
  canopyUnavailableError,
} from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import type { RunLogFiles } from './run-log-files';
import {
  MAX_SCRIPT_OUTPUT_BYTES,
  runScriptProcess,
  type RunScriptProcessOptions,
  type ScriptProcessHost,
  type ScriptProcessOutcome,
} from './process-runner';
import {
  runScriptTerminal,
  type RunScriptTerminalOptions,
  type ScriptTerminalHost,
  type ScriptTerminalPort,
} from './terminal-runner';
import {
  ScriptRunRegistry,
  type ScriptProcessResult,
  type StoppedScriptRun,
} from './run-registry';
import {
  ScriptRunLogStore,
  toWorkerScriptExecution,
  type ScriptRunLogPaths,
  type RunLogProcessLock,
  type ScriptRunLogRef,
  type ScriptRunWriterFence,
} from './script-run-log';

/** When a run's process is identified again, after its shell may have exec'd its command (CAN-6482). */
const SCRIPT_CHILD_REFRESH_MS = 2_000;

/** Where a run executes and the environment it gets, on this worker. */
export interface ScriptExecutionPlace {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * The trusted host side of `worker.script.*`: process effects, the run-log
 * location and durability, and the projection of a portable scope and
 * context onto this worker's checkouts and environment.
 */
export interface ScriptExecutionWorkerHost
  extends ScriptProcessHost, Pick<ScriptTerminalHost, 'revealTerminal'> {
  readonly secrets: ExecutionSecretSource;
  readonly authorityId: string;
  readonly targetId?: string;
  readonly logPaths: ScriptRunLogPaths;
  readonly logFiles: RunLogFiles;
  readonly writerFence?: ScriptRunWriterFence;
  /** Serializes this host's run-log writes with other processes' (CAN-5839). */
  readonly logLock?: RunLogProcessLock;
  /**
   * The checkout and environment a context names. Throws
   * {@link scriptContextUnavailableError} when it does not exist here.
   */
  resolvePlace(
    scope: WorkerScriptExecuteParams['scope'],
    context: WorkerScriptContext,
    secrets: RedeemedExecutionSecrets,
    execution: CanopyHostExecution | undefined,
  ): Promise<ScriptExecutionPlace>;
  /**
   * This worker's `worker.terminal` port, for runs that need a terminal
   * (CAN-5082). Loaded on first use so ordinary runs never load the PTY
   * backend; a host without terminals refuses those runs.
   */
  terminals?(): Promise<ScriptTerminalPort>;
  warn?(message: string, details: Record<string, unknown>): void;
}

/**
 * What an in-process caller sees of a run while it executes. The daemon
 * carries none of this until CAN-5087; its clients read the run log.
 */
export interface ScriptExecutionObserver {
  onProcessStarted?(): void;
  onLines?(lines: string[]): void;
  onData?(chunk: Buffer, stream: 'stdout' | 'stderr'): void;
  onFinished?(result: ScriptProcessOutcome): void;
}

export interface ScriptExecuteOptions {
  /** Already redeemed by the caller; `params.secrets` is then not redeemed again. */
  readonly secrets?: RedeemedExecutionSecrets;
  /** The request's host execution (CAN-5496), passed to `resolvePlace`. */
  readonly execution?: CanopyHostExecution;
  /** Lines reach observers that subscribe after it starts: a run served over the protocol. */
  readonly relayLines?: boolean;
}

/** Notifies a run's in-process observers of a run another host executes (CAN-5087). */
export interface ScriptExecutionRelay {
  processStarted(): void;
  lines(lines: string[]): void;
  finished(outcome: ScriptProcessOutcome): void;
}

/** `starting`: dispatched, its process not yet started. */
export type ScriptExecutionState = 'absent' | 'starting' | 'running';

export interface WorkerScriptHandlerOptions {
  /** The run outlives its request: only a cancel, its timeout or the host's stop ends it (the daemon). */
  readonly detached?: boolean;
}

export function scriptContextUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.script.contextUnavailable',
    message: 'The checkout this script runs in is unavailable.',
    retry: { kind: 'never' },
  });
}

function executionInProgressError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'worker.script.executionInProgress',
    message: 'A run with this execution id is already running.',
    retry: { kind: 'never' },
  });
}

function terminalUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This worker cannot run scripts in a terminal.',
    retry: { kind: 'never' },
  });
}

export function idempotencyKeyReusedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'worker.script.idempotencyKeyReused',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

function toExecuteResult(
  executionId: string,
  outcome: ScriptProcessResult &
    Partial<Pick<ScriptProcessOutcome, 'outputBytes' | 'outputTruncated'>>,
  recorded: boolean,
  logTruncated?: WorkerScriptExecuteResult['logTruncated'],
): WorkerScriptExecuteResult {
  return {
    executionId,
    status: outcome.success
      ? 'success'
      : outcome.exitCode === null && !outcome.timedOut
        ? 'cancelled'
        : 'failed',
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    durationMs: Math.max(0, Math.round(outcome.durationMs)),
    outputBytes:
      outcome.outputBytes ?? Buffer.byteLength(outcome.output, 'utf8'),
    outputTruncated: outcome.outputTruncated ?? false,
    recorded,
    ...(logTruncated && { logTruncated }),
  };
}

/** A failed log append's system code, never its message or path. */
function logDrop(
  error: unknown,
): NonNullable<WorkerScriptExecuteResult['logTruncated']> {
  const { code } = canopyErrorDiagnostic(error);
  return code === undefined ? {} : { errno: code };
}

/**
 * The worker side of script execution (CAN-4143): the process runner, the
 * registry of running scripts, and the durable run log, behind
 * `worker.script.*`. Interactive runs execute in the worker's own terminals
 * (CAN-5082); hook commands (CAN-4146) run here without a dispatch record
 * and join the same registry.
 */
export class ScriptExecutionWorker {
  readonly registry = new ScriptRunRegistry();
  readonly logs: ScriptRunLogStore;
  private readonly observers = new Map<string, Set<ScriptExecutionObserver>>();
  private readonly inFlight = new Set<Promise<WorkerScriptExecuteResult>>();
  /** Every executing run's stop, from its acceptance on. */
  private readonly stops = new Map<string, AbortController>();
  private stopping = false;
  private readonly executing = new Set<string>();
  /** Every executing run whose process has not started, recorded or not. */
  private readonly unstarted = new Set<string>();
  private readonly executingScopes = new Map<
    string,
    WorkerScriptExecuteParams['scope']
  >();
  /**
   * Logged runs between their dispatch and their process's start, so a stop
   * in that window cancels them before anything is spawned.
   */
  private readonly starting = new Map<
    string,
    {
      projectId: string;
      worktreeId: string;
      scriptKey: string;
      record: NonNullable<WorkerScriptExecuteParams['record']>;
      stop: AbortController;
      settled: Promise<WorkerScriptExecuteResult | null>;
    }
  >();

  constructor(private readonly host: ScriptExecutionWorkerHost) {
    this.logs = new ScriptRunLogStore({
      paths: host.logPaths,
      files: host.logFiles,
      ...(host.warn ? { warn: host.warn.bind(host) } : {}),
      ...(host.writerFence ? { writerFence: host.writerFence } : {}),
      ...(host.logLock ? { processLock: host.logLock } : {}),
    });
  }

  /** Observe a run by its execution id; register before executing it. */
  observe(executionId: string, observer: ScriptExecutionObserver): () => void {
    let set = this.observers.get(executionId);
    if (!set) {
      set = new Set();
      this.observers.set(executionId, set);
    }
    set.add(observer);
    return (): void => {
      const current = this.observers.get(executionId);
      current?.delete(observer);
      if (current?.size === 0) this.observers.delete(executionId);
    };
  }

  private observesLines(executionId: string): boolean {
    return Array.from(this.observers.get(executionId) ?? []).some(
      (observer) => observer.onLines !== undefined,
    );
  }

  private notify(
    executionId: string,
    each: (observer: ScriptExecutionObserver) => void,
  ): void {
    for (const observer of Array.from(this.observers.get(executionId) ?? []))
      try {
        each(observer);
      } catch (error) {
        this.host.warn?.('[worker-scripts] A run observer failed', {
          error: error instanceof Error ? error.name : 'unknown error',
        });
      }
  }

  /**
   * Run a process on this worker without a run log or dispatch record: the
   * hook runner's commands until CAN-4146 moves them.
   */
  runProcess(options: RunScriptProcessOptions): Promise<ScriptProcessOutcome> {
    return runScriptProcess(this.host, this.registry, options);
  }

  /**
   * Run a command in one of this worker's terminals without a run log or
   * dispatch record: the hook runner's interactive commands until CAN-4146
   * moves them. Refuses when the host has no terminals.
   */
  runTerminal(
    options: RunScriptTerminalOptions,
  ): Promise<ScriptProcessOutcome> {
    const host = this.host;
    if (!host.terminals) return Promise.reject(terminalUnavailableError());
    return runScriptTerminal(
      host,
      () => host.terminals?.() ?? Promise.reject(terminalUnavailableError()),
      this.registry,
      options,
    );
  }

  /** Whether a run with this execution id executes here, in this worktree. */
  executionState(
    executionId: string,
    scope: WorkerScriptScope,
  ): ScriptExecutionState {
    const executing = this.executingScopes.get(executionId);
    if (
      !this.executing.has(executionId) ||
      executing?.workspaceId !== scope.workspaceId ||
      executing.worktreeId !== scope.worktreeId
    )
      return 'absent';
    return this.unstarted.has(executionId) ? 'starting' : 'running';
  }

  /**
   * Logged runs not yet started, which may be in neither the registry nor
   * the run log yet; a run leaves this list as the registry takes it.
   */
  startingRuns(): {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly scriptKey: string;
    readonly invocation: NonNullable<
      WorkerScriptExecuteParams['record']
    >['invocation'];
    readonly script: NonNullable<WorkerScriptExecuteParams['record']>['script'];
  }[] {
    return Array.from(
      this.starting.values(),
      ({ projectId, worktreeId, scriptKey, record }) => ({
        projectId,
        worktreeId,
        scriptKey,
        invocation: record.invocation,
        script: record.script,
      }),
    );
  }

  /** The observers of a run another host executes. */
  relay(executionId: string): ScriptExecutionRelay {
    return {
      processStarted: (): void =>
        this.notify(executionId, (observer) => observer.onProcessStarted?.()),
      lines: (lines): void =>
        this.notify(executionId, (observer) => observer.onLines?.(lines)),
      finished: (outcome): void =>
        this.notify(executionId, (observer) => observer.onFinished?.(outcome)),
    };
  }

  assertServedScope(scope: {
    readonly authorityId?: string;
    readonly targetId?: string;
  }): void {
    this.assertServed(scope);
  }

  private assertServed(scope: {
    readonly authorityId?: string;
    readonly targetId?: string;
  }): void {
    if (
      (scope.authorityId !== undefined &&
        scope.authorityId !== this.host.authorityId) ||
      (scope.targetId !== undefined && scope.targetId !== this.host.targetId)
    )
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'The selected script authority or target is unavailable.',
        retry: { kind: 'never' },
      });
  }

  execute(
    params: WorkerScriptExecuteParams,
    signal?: AbortSignal,
    options: ScriptExecuteOptions = {},
  ): Promise<WorkerScriptExecuteResult> {
    if (this.stopping)
      return Promise.reject(
        canopyUnavailableError('This worker is stopping and runs no scripts.'),
      );
    const run = this.run(params, signal, options);
    this.inFlight.add(run);
    const done = (): void => {
      this.inFlight.delete(run);
    };
    void run.then(done, done);
    return run;
  }

  /**
   * The host's stop: refuses new runs, stops every executing run, started or
   * not, and resolves once each has ended with its run log written.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.stops.forEach((stop) => stop.abort());
    await this.registry.drainAll();
    await Promise.allSettled(Array.from(this.inFlight));
  }

  private async run(
    params: WorkerScriptExecuteParams,
    signal: AbortSignal | undefined,
    options: ScriptExecuteOptions,
  ): Promise<WorkerScriptExecuteResult> {
    this.assertServed(params.scope);
    if (params.terminal && !this.host.terminals)
      throw terminalUnavailableError();
    const { executionId, scope, record } = params;
    if (this.executing.has(executionId)) throw executionInProgressError();
    this.executing.add(executionId);
    this.unstarted.add(executionId);
    this.executingScopes.set(executionId, scope);
    const stop = new AbortController();
    this.stops.set(executionId, stop);
    const forward = (): void => stop.abort();
    if (signal?.aborted) stop.abort();
    else signal?.addEventListener('abort', forward, { once: true });
    const settle: { done: (result: WorkerScriptExecuteResult | null) => void } =
      { done: (): void => undefined };
    if (
      record !== undefined &&
      scope.workspaceId !== undefined &&
      scope.worktreeId !== undefined
    )
      this.starting.set(executionId, {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        scriptKey: record.script.scriptKey,
        record,
        stop,
        settled: new Promise((resolve) => {
          settle.done = resolve;
        }),
      });
    let result: WorkerScriptExecuteResult | null = null;
    try {
      result = await this.start(params, stop.signal, options);
      return result;
    } finally {
      signal?.removeEventListener('abort', forward);
      this.starting.delete(executionId);
      this.unstarted.delete(executionId);
      this.executing.delete(executionId);
      this.executingScopes.delete(executionId);
      this.stops.delete(executionId);
      settle.done(result);
    }
  }

  private async start(
    params: WorkerScriptExecuteParams,
    signal: AbortSignal,
    options: ScriptExecuteOptions,
  ): Promise<WorkerScriptExecuteResult> {
    const { executionId, scope, record } = params;
    const secrets =
      options.secrets ??
      (await redeemExecutionSecrets(
        this.host.secrets,
        { operation: 'worker.script.execute', key: executionId },
        params.secrets,
        signal,
      ));
    const place = await this.host.resolvePlace(
      scope,
      params.context,
      secrets,
      options.execution,
    );
    const projectId = scope.workspaceId;
    const worktreeId = scope.worktreeId;
    const logged =
      record !== undefined &&
      projectId !== undefined &&
      worktreeId !== undefined;
    // The host's fences refuse a start before its log is written.
    if (logged) this.host.assertStartAllowed?.(projectId, worktreeId);
    let ref: ScriptRunLogRef | null = null;
    if (logged)
      ref = await this.logs
        .start({
          projectId,
          worktreeId,
          script: record.script,
          invocation: record.invocation,
          runId: executionId,
        })
        .catch(() => null);
    let appending: Promise<void> = Promise.resolve();
    // The first dropped append: the log misses lines, so it is not recorded.
    const log: { dropped?: WorkerScriptExecuteResult['logTruncated'] } = {};
    let outcome: ScriptProcessOutcome;
    if (signal.aborted) {
      // Stopped while it was starting: nothing is spawned.
      outcome = {
        success: false,
        exitCode: null,
        output: '',
        timedOut: false,
        durationMs: 0,
        outputBytes: 0,
        outputTruncated: false,
        failure: null,
      };
      const recorded =
        ref !== null &&
        (await this.logs.complete({ ref, response: outcome }).then(
          () => true,
          () => false,
        ));
      this.notify(executionId, (observer) => observer.onFinished?.(outcome));
      return toExecuteResult(executionId, outcome, recorded);
    }
    // Lines are buffered only for a run log, a run an output stream can
    // join, or a line observer: an If Command gate reads raw output and
    // keeps its own cap.
    const onChunk =
      ref !== null ||
      options.relayLines === true ||
      this.observesLines(executionId)
        ? (lines: string[]): void => {
            const logRef = ref;
            if (logRef)
              appending = appending
                .then(() => this.logs.append({ ref: logRef, lines }))
                .catch((error: unknown) => {
                  log.dropped ??= logDrop(error);
                });
            this.notify(executionId, (observer) => observer.onLines?.(lines));
          }
        : undefined;
    const onProcessStarted = (): void => {
      // The registry reaches it from here on.
      this.starting.delete(executionId);
      this.unstarted.delete(executionId);
      this.notify(executionId, (observer) => observer.onProcessStarted?.());
    };
    // A restart can then prove the process is this run's before a reap
    // (CAN-6482). The record is refreshed once the shell has had time to
    // exec a lone command, which changes the executable the OS reports.
    const onProcessPid = (pid: number): void => {
      const logRef = ref;
      if (logRef === null) return;
      const record = (refresh: boolean): void => {
        void this.logs
          .recordChild({ ref: logRef, pid, refresh })
          .catch(() => undefined);
      };
      record(false);
      setTimeout(() => record(true), SCRIPT_CHILD_REFRESH_MS).unref();
    };
    const tracking = logged
      ? {
          projectId,
          worktreeId,
          scriptKey: record.script.scriptKey,
          runId: executionId,
          script: record.script,
          invocation: record.invocation,
          ...(ref ? { logRef: ref } : {}),
        }
      : undefined;
    // A recorded run's processes carry its id, so a later group Force stop
    // can tie each one to it (CAN-6601).
    const runEnv: NodeJS.ProcessEnv = logged
      ? { ...place.env, [SCRIPT_RUN_MARKER_ENV]: executionId }
      : place.env;
    try {
      outcome = params.terminal
        ? await this.runTerminal({
            script: params.command,
            cwd: place.cwd,
            env: runEnv,
            ...(params.shell ? { shell: params.shell } : {}),
            shellStartup: params.shellStartup,
            timeoutMs: params.timeoutMs,
            backgroundPriority: params.priority === 'background',
            signal,
            ...(params.terminal.title !== undefined
              ? { title: params.terminal.title }
              : {}),
            ...(onChunk ? { onChunk } : {}),
            onProcessStarted,
            ...(tracking ? { tracking } : {}),
          })
        : await this.runProcess({
            script: params.command,
            cwd: place.cwd,
            env: runEnv,
            ...(params.shell ? { shell: params.shell } : {}),
            shellStartup: params.shellStartup,
            timeoutMs: params.timeoutMs,
            backgroundPriority: params.priority === 'background',
            signal,
            ...(onChunk ? { onChunk } : {}),
            // A run log keeps whole lines to its own budget; a relay keeps
            // no more of a line than the output cap.
            ...(onChunk && ref === null
              ? { maxLineLength: MAX_SCRIPT_OUTPUT_BYTES }
              : {}),
            onData: (chunk, stream): void => {
              this.notify(executionId, (observer) =>
                observer.onData?.(chunk, stream),
              );
            },
            onProcessStarted,
            onProcessPid,
            ...(tracking ? { tracking } : {}),
          });
    } catch (error) {
      // A start refused after the log began still closes the log.
      const logRef = ref;
      if (logRef) {
        await appending;
        const message = error instanceof Error ? error.message : String(error);
        await this.logs
          .append({ ref: logRef, lines: message.split('\n') })
          .catch(() => undefined);
        await this.logs
          .complete({
            ref: logRef,
            response: {
              success: false,
              exitCode: 1,
              timedOut: false,
              durationMs: 0,
            },
          })
          .catch(() => undefined);
      }
      throw error;
    }
    let recorded = ref !== null;
    if (ref) {
      await appending;
      recorded =
        (await this.logs.complete({ ref, response: outcome }).then(
          () => true,
          () => false,
        )) && log.dropped === undefined;
    }
    this.notify(executionId, (observer) => observer.onFinished?.(outcome));
    return toExecuteResult(executionId, outcome, recorded, log.dropped);
  }

  async cancel(
    params: WorkerScriptExecutionCancelParams,
  ): Promise<WorkerScriptExecutionCancelResult> {
    this.assertServed(params.scope);
    const target = {
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      scriptKey: params.scriptKey,
    };
    const starting = Array.from(this.starting.entries()).filter(
      ([executionId, run]) =>
        run.projectId === target.projectId &&
        run.worktreeId === target.worktreeId &&
        run.scriptKey === target.scriptKey &&
        (params.executionId === undefined ||
          params.executionId === executionId),
    );
    starting.forEach(([, run]) => run.stop.abort());
    const [stopped, started] = await Promise.all([
      params.drain === true
        ? // Ends each run's whole process tree and settles once it has exited
          // (CAN-5839): a stop settles when the shell does.
          this.registry
            .drainMatchingConfirmed(
              target,
              (tracking) =>
                tracking.scriptKey === target.scriptKey &&
                (tracking.kind ?? 'script') === 'script' &&
                (params.executionId === undefined ||
                  (tracking.runId ?? tracking.logRef?.runId) ===
                    params.executionId),
            )
            .catch((error: unknown): never => {
              throw new CanopyOperationError(
                {
                  kind: 'internal',
                  message:
                    "A script run's processes could not be confirmed ended.",
                  retry: { kind: 'never' },
                },
                error,
              );
            })
        : params.executionId === undefined
          ? this.registry.stopEach(target)
          : this.registry
              .stopRun({ ...target, runId: params.executionId })
              .then((run): StoppedScriptRun[] => (run ? [run] : [])),
      Promise.all(starting.map(([, run]) => run.settled)),
    ]);
    const reported = new Set<string>();
    return {
      stopped: [
        ...stopped.flatMap(({ response, tracking }) => {
          const executionId = tracking?.runId ?? tracking?.logRef?.runId;
          return executionId === undefined
            ? []
            : [
                toExecuteResult(
                  executionId,
                  response,
                  tracking?.logRef !== undefined,
                ),
              ];
        }),
        ...started.flatMap((result) => (result ? [result] : [])),
      ].filter((result) => {
        if (reported.has(result.executionId)) return false;
        reported.add(result.executionId);
        return true;
      }),
    };
  }

  async clear(
    params: WorkerScriptExecutionClearParams,
  ): Promise<WorkerScriptExecutionClearResult> {
    this.assertServed(params.scope);
    const outcome = await this.logs.clear({
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      scriptKey: params.scriptKey,
      runId: params.executionId,
    });
    if (outcome === 'active')
      throw new CanopyOperationError({
        kind: 'conflict',
        code: 'worker.script.executionInProgress',
        message: 'This run is still running, so it cannot be cleared.',
        retry: { kind: 'never' },
      });
    return { cleared: outcome === 'cleared' };
  }

  /**
   * An orphaned run's live group members once its leader has exited, for the
   * user's confirmation of a group Force stop (CAN-6601).
   */
  async groupMembers(
    params: WorkerScriptExecutionGroupMembersParams,
  ): Promise<WorkerScriptExecutionGroupMembersResult> {
    this.assertServed(params.scope);
    const listing = await this.logs.groupMembers({
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      scriptKey: params.scriptKey,
      runId: params.executionId,
    });
    if (listing === 'absent' || listing === 'not_orphaned')
      throw notOrphanedError();
    if (listing.kind === 'unsupported') throw groupsUnavailableError();
    if (listing.kind !== 'members')
      return { state: listing.kind, offerable: false, members: [] };
    // A group too large to show whole is never offered.
    const shown = listing.members.slice(0, WORKER_SCRIPT_GROUP_MAX_MEMBERS);
    return {
      state: 'listed',
      offerable: listing.offerable && shown.length === listing.members.length,
      members: shown.map((member) => ({
        pid: member.pid,
        startIdentity: member.startIdentity,
        startedAt: new Date(member.startedAtMs).toISOString(),
        command: member.command.slice(0, 256),
        carriesRunId: member.carriesRunId,
      })),
    };
  }

  /** `null` when the key's latest run isn't the orphaned run the Stop names. */
  async orphanSpawner(
    params: WorkerScriptExecutionStopParams,
  ): Promise<string | undefined | null> {
    this.assertServed(params.scope);
    const found = await this.logs.orphanSpawner({
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      scriptKey: params.scriptKey,
      runId: params.executionId,
    });
    return typeof found === 'string' ? null : found.spawner;
  }

  async stopOrphan(
    params: WorkerScriptExecutionStopParams,
  ): Promise<WorkerScriptExecutionStopResult> {
    this.assertServed(params.scope);
    if (params.mode === 'force_group') return this.stopOrphanGroup(params);
    const outcome = await this.logs.stopOrphan({
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      scriptKey: params.scriptKey,
      runId: params.executionId,
      mode: params.mode,
      confirmed: params.confirmed === true,
    });
    switch (outcome) {
      case 'absent':
      case 'not_orphaned':
        throw notOrphanedError();
      case 'not_owner':
        throw notOwnerError();
      case 'unconfirmed':
        throw confirmationRequiredError();
      case 'unsupported':
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'This host cannot stop a process a restart left running.',
          retry: { kind: 'never' },
        });
      default:
        return { outcome };
    }
  }

  /**
   * A user's confirmed group Force stop (CAN-6601): refused without the
   * confirmation and the members the user saw, or when the group read again
   * now isn't the one confirmed.
   */
  private async stopOrphanGroup(
    params: WorkerScriptExecutionStopParams,
  ): Promise<WorkerScriptExecutionStopResult> {
    const outcome = await this.logs.stopOrphanGroup({
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      scriptKey: params.scriptKey,
      runId: params.executionId,
      confirmed: params.confirmed === true,
      members: params.members ?? [],
    });
    if (outcome === 'absent' || outcome === 'not_orphaned')
      throw notOrphanedError();
    if (outcome === 'not_owner') throw notOwnerError();
    if (outcome === 'unconfirmed') throw confirmationRequiredError();
    switch (outcome.kind) {
      case 'done':
        return { outcome: outcome.outcome, members: [...outcome.members] };
      case 'unverifiable':
        return { outcome: 'unverifiable' };
      case 'unsupported':
        throw groupsUnavailableError();
      default:
        throw new CanopyOperationError({
          kind: 'conflict',
          code: 'worker.script.groupChanged',
          message:
            "This run's processes changed since they were listed, so none was stopped.",
          retry: { kind: 'never' },
        });
    }
  }

  async get(
    params: WorkerScriptExecutionGetParams,
  ): Promise<WorkerScriptExecutionGetResult> {
    this.assertServed(params.scope);
    const { meta, lines } = await this.logs.readTail({
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      scriptKey: params.scriptKey,
      maxLines: params.tailLines ?? 0,
    });
    return {
      run: meta ? { execution: toWorkerScriptExecution(meta), lines } : null,
    };
  }

  async list(
    params: WorkerScriptExecutionListParams,
  ): Promise<WorkerScriptExecutionListResult> {
    this.assertServed(params.scope);
    const runs = await this.logs.listTails({
      projectId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      maxLines: params.tailLines ?? 0,
    });
    return {
      runs: runs.map(({ meta, lines }) => ({
        execution: toWorkerScriptExecution(meta),
        lines,
      })),
    };
  }
}

export interface WorkerScriptHandlers {
  queries: {
    'worker.script.execution.get': CanopyQueryHandler<
      'worker.script.execution.get',
      CanopyHandlerContext
    >;
    'worker.script.execution.groupMembers': CanopyQueryHandler<
      'worker.script.execution.groupMembers',
      CanopyHandlerContext
    >;
    'worker.script.execution.list': CanopyQueryHandler<
      'worker.script.execution.list',
      CanopyHandlerContext
    >;
  };
  instructions: {
    'worker.script.execute': CanopyInstructionHandler<
      'worker.script.execute',
      CanopyHandlerContext
    >;
    'worker.script.execution.cancel': CanopyInstructionHandler<
      'worker.script.execution.cancel',
      CanopyHandlerContext
    >;
    'worker.script.execution.clear': CanopyInstructionHandler<
      'worker.script.execution.clear',
      CanopyHandlerContext
    >;
    'worker.script.execution.stop': CanopyInstructionHandler<
      'worker.script.execution.stop',
      CanopyHandlerContext
    >;
  };
}

/** The `worker.script.*` handlers over one worker's script execution. */
export function createWorkerScriptHandlers(
  worker: ScriptExecutionWorker,
  options: WorkerScriptHandlerOptions = {},
): WorkerScriptHandlers {
  const executions = new KeyedOutcomes<WorkerScriptExecuteResult>({
    reusedError: idempotencyKeyReusedError,
  });
  const cancellations = new KeyedOutcomes<WorkerScriptExecutionCancelResult>({
    reusedError: idempotencyKeyReusedError,
  });
  const clears = new KeyedOutcomes<WorkerScriptExecutionClearResult>({
    reusedError: idempotencyKeyReusedError,
  });
  const stops = new KeyedOutcomes<WorkerScriptExecutionStopResult>({
    reusedError: idempotencyKeyReusedError,
  });
  return {
    queries: {
      'worker.script.execution.get': (params) => worker.get(params),
      'worker.script.execution.groupMembers': (params) =>
        worker.groupMembers(params),
      'worker.script.execution.list': (params) => worker.list(params),
    },
    instructions: {
      // The run belongs to the request that started it unless the host
      // detaches it (the daemon, CAN-5087): its abort (a cancelled dispatch,
      // or the caller's cancellation) stops the process.
      'worker.script.execute': (params, context) =>
        executions.run(context, params, () =>
          worker.execute(
            params,
            options.detached === true ? undefined : context.signal,
            {
              relayLines: true,
              ...(context.execution ? { execution: context.execution } : {}),
            },
          ),
        ),
      'worker.script.execution.cancel': (params, context) =>
        cancellations.run(context, params, () => worker.cancel(params)),
      'worker.script.execution.clear': (params, context) =>
        clears.run(context, params, () => worker.clear(params)),
      'worker.script.execution.stop': (params, context) =>
        stops.run(context, params, () => worker.stopOrphan(params)),
    },
  };
}

function notOrphanedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'worker.script.notOrphaned',
    message: 'This run is not an orphaned run, so it cannot be stopped.',
    retry: { kind: 'never' },
  });
}

function notOwnerError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.script.notOwner',
    message:
      "This run was started by another part of the app, so it can't be stopped here.",
    retry: { kind: 'never' },
  });
}

function confirmationRequiredError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.script.confirmationRequired',
    message:
      "This process can't be verified as the run's own; stop it only after the user confirms.",
    retry: { kind: 'never' },
  });
}

function groupsUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This host has no process groups to stop.',
    retry: { kind: 'never' },
  });
}
