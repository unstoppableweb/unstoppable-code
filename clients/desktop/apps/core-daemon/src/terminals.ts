import { basename } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  filesystemSnapshotFailure,
  isFilesystemSnapshotUnavailable,
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { TRUNCATION_MARKER_BYTES } from '@canopy/core-runtime/node/terminal';
import { TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL } from '@canopy/protocol/terminal';
import {
  createWorkerTerminalHandlers,
  TerminalHostRequestError,
  TerminalHostSupervisor,
  type TerminalHostLaunch,
  type TerminalHostProcess,
  type TerminalHostTerminal,
  type WorkerTerminalHandlerOptions,
} from '@canopy/core-runtime/node/terminal/host';
import {
  TerminalRecordAuthority,
  TerminalRecordRepository,
  terminalRecordDir,
  terminalRecordProjectDir,
  validateTerminalRecordOp,
  type TerminalRecordRegistration,
} from '@canopy/core-runtime/node/terminal/record';
import type {
  ExecutionHostBudget,
  OwnedExecutionHostPort,
} from '@canopy/core-platform/execution-host';
import {
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_QUERY_DEFINITIONS,
  WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_RECORD_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS,
  WORKER_TERMINAL_RECORD_WATERMARK_KEY_MAX_LENGTH,
  WORKER_TERMINAL_SCHEMA_REVISIONS,
  WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS,
  WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { DAEMON_TERMINAL_HOST_ENTRY } from '@canopy/core-platform/execution-host/daemon-payload';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  ProvenProcessGroups,
  type ProcessGroupTableReader,
} from '@canopy/core-platform/execution-host/process-group';
import {
  accountExecutionHost,
  type DaemonExecutionAccounting,
} from './execution';

/**
 * The terminal host's limits. Terminal output lives in replay windows of at
 * most 1 MiB for at most 48 terminals, so these leave wide headroom; a host
 * past them is stopped and its terminals reported lost.
 */
export const DAEMON_TERMINAL_HOST_BUDGET: ExecutionHostBudget = {
  heapMb: 768,
  rssMb: 1536,
};

/**
 * Every `worker.terminal.*` operation the daemon serves (CAN-5088), with
 * the worktree terminal record (CAN-7051) and the events stream (CAN-8038).
 */
export const DAEMON_TERMINAL_DEFINITIONS = {
  queries: {
    ...WORKER_TERMINAL_QUERY_DEFINITIONS,
    ...WORKER_TERMINAL_RECORD_QUERY_DEFINITIONS,
  },
  instructions: {
    ...WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_SESSION_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_RECORD_LIFECYCLE_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_RECORD_INSTRUCTION_DEFINITIONS,
  },
  streams: {
    ...WORKER_TERMINAL_STREAM_DEFINITIONS,
    ...WORKER_TERMINAL_EVENTS_STREAM_DEFINITIONS,
  },
};

export interface DaemonTerminalOptions {
  /** Launches budgeted execution hosts: the daemon relaunched in entry mode. */
  readonly hosts: OwnedExecutionHostPort;
  /** Stops what the hosts ran on, after they stopped. */
  readonly shutdown?: () => Promise<void>;
  /** Resolves the selected scope and its trusted owner on every request. */
  readonly resolveScope: FilesystemScopeResolver;
  /**
   * The daemon's execution accounting: the terminal host holds a `terminal`
   * lease and a registration of its process tree while it runs (CAN-5690).
   */
  readonly accounting?: DaemonExecutionAccounting;
  /** Observes each terminal host that ended under its terminals. */
  readonly onHostLost?: (report: {
    readonly code: number;
    readonly lost: number;
  }) => void;
  /** The daemon's data root, which holds `terminal-records/` (CAN-7051). */
  readonly dataRoot: string;
  /** The host's directory flush after each record install. */
  readonly flushDirectorySync: (directory: string) => void;
  readonly log?: (message: string, details: Record<string, unknown>) => void;
  /**
   * Env a managed create adds before it starts: a daemon-owned Claude
   * terminal's route token (CAN-9905, `claude-terminal-hooks.ts`).
   */
  readonly launchEnvironment?: WorkerTerminalHandlerOptions['launchEnvironment'];
  /**
   * Tests only: give every Claude worker spawn its own private terminal host
   * (the win32 default; see {@link createDaemonTerminalRuntime}).
   */
  readonly isolateManagedTerminalHosts?: boolean;
}

function rootNotFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'worker.terminal.notFound',
    message: 'The terminal directory is not in this scope.',
    retry: { kind: 'never' },
  });
}

export interface VerifiedTerminalProcessGroupReaper {
  readonly own: (
    pid: number,
    members?: ReadonlyArray<readonly [number, string]>,
  ) => void;
  readonly release: (pid: number) => void;
  readonly kill: (pid: number) => Promise<void>;
  readonly drainPendingKills: () => Promise<void>;
}

/** Verifies POSIX PTY groups by `(pid, startTime)` before `-pid` SIGKILL. */
export function createVerifiedTerminalProcessGroupReaper(
  opts: {
    readonly platform?: NodeJS.Platform;
    readonly read?: ProcessGroupTableReader;
    readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
    readonly log?: (message: string) => void;
  } = {},
): VerifiedTerminalProcessGroupReaper {
  const os = opts.platform ?? hostOperatingSystem();
  const supported = (pid: number): boolean =>
    (os === 'linux' || os === 'darwin') && Number.isSafeInteger(pid) && pid > 1;
  let seq = 0;
  const entries = new Map<number, { token: number; killing: boolean }>();
  const pending = new Set<Promise<void>>();
  const groups = new ProvenProcessGroups({
    max: 256,
    log: opts.log ?? ((): void => undefined),
    ...(opts.read && { read: opts.read }),
    ...(opts.kill && { kill: opts.kill }),
    onRefresh: ({ gone }): void => {
      for (const pid of gone) {
        if (!entries.get(pid)?.killing) entries.delete(pid);
      }
    },
  });
  const drop = (pid: number): void => {
    entries.delete(pid);
    groups.release(pid);
  };
  return {
    own: (pid, members): void => {
      if (!supported(pid)) return;
      const hasProof = members !== undefined && members.length > 0;
      const existing = entries.get(pid);
      if (!hasProof && existing && !existing.killing && groups.has(pid)) return;
      const declared = hasProof
        ? groups.adopt(
            pid,
            members.map(([p, s]): [number, string] => [p, s]),
          )
        : groups.declare(pid);
      if (!declared) return;
      entries.set(pid, { token: ++seq, killing: false });
      if (!hasProof) void groups.refresh().catch(() => undefined);
    },
    release: (pid): void => {
      if (supported(pid)) drop(pid);
    },
    kill: (pid): Promise<void> => {
      const entry = entries.get(pid);
      if (!supported(pid) || !entry || entry.killing || !groups.has(pid))
        return Promise.resolve();
      entry.killing = true;
      const { token } = entry;
      const task = groups
        .refresh()
        .then(({ proven }) => {
          if (entries.get(pid)?.token === token && proven.includes(pid))
            groups.signal('SIGKILL', [pid]);
        })
        .catch(() => undefined)
        .finally(() => {
          if (entries.get(pid)?.token === token) drop(pid);
          pending.delete(task);
        });
      pending.add(task);
      return task;
    },
    drainPendingKills: (): Promise<void> =>
      Promise.allSettled(pending).then(() => undefined),
  };
}

/**
 * `worker.terminal.*` over a supervised terminal host process (CAN-5088).
 * The host is this daemon relaunched in its execution host entry mode, in
 * its own owned process tree under {@link DAEMON_TERMINAL_HOST_BUDGET}; it
 * starts with the first terminal and again after it ends. The module's
 * service stops it in phase 5, killing every terminal first: terminals hold
 * no keep-alive obligation (D4), so they end with the daemon.
 */
/**
 * In-process managed-terminal port backed by the daemon's supervised terminal
 * host (CAN-9909 B4). Used by the daemon Claude worker runner to launch and
 * stop exact-environment managed commands without routing through the public
 * `worker.terminal.create` wire operation.
 */
export interface DaemonManagedTerminalPort {
  spawn(request: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly cwd: string;
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly title: string;
    readonly chatId?: string;
    readonly sessionKey?: string;
    readonly cols?: number;
    readonly rows?: number;
    readonly onExit?: (exit: {
      readonly exitCode: number | null;
      readonly signal: string | null;
    }) => void;
    /** Fences the create at the host before its OS spawn. */
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly terminalId: string;
    readonly unsubscribeExit?: () => void;
  }>;
  kill(terminalId: string, signal?: string): Promise<void>;
  release(terminalId: string, signal?: string): Promise<void>;
  /** See {@link classifyManagedTerminalSpawnError}. */
  classifySpawnError(error: unknown): 'no_terminal' | 'unconfirmed';
  onExit(
    terminalId: string,
    listener: (exit: {
      readonly exitCode: number | null;
      readonly signal: string | null;
    }) => void,
  ): () => void;
}

export interface DaemonTerminalRuntime {
  readonly module: RuntimeModule;
  readonly managed: DaemonManagedTerminalPort;
}

/**
 * The supervisor's `unavailable` answer for a create it fenced before the
 * OS spawn; the managed port throws the same error for a create aborted
 * before it reached the supervisor.
 */
const ABORTED_CREATE_MESSAGE = 'The terminal host request was aborted.';

/**
 * The supervisor's own `failed` answers to a create whose PTY may still be
 * alive (CAN-9909 #14863): the host stopped answering or died mid-create, a
 * cancelled create's release was never confirmed, or its leader exited
 * before the drain was confirmed. Kept in step with supervisor.ts by the
 * runner hardening golden.
 */
export const UNCONFIRMED_SPAWN_FAILURES: readonly string[] = [
  'The terminal host did not answer create.',
  'The terminal host stopped during create.',
  'The terminal host stopped before confirming release.',
  'Cancelled terminal exited before confirmed drain.',
];
const UNCONFIRMED_SPAWN_FAILURE_PREFIX =
  'Failed to release cancelled terminal:';

/**
 * Classifies a rejected managed create for the Claude worker spawn
 * lifecycle, which removes the run's runtime folder only for `no_terminal`.
 * `no_terminal`: the host refused the create (any host-reported error), the
 * create was fenced before its OS spawn (`unavailable`), or a cancelled
 * create's PTY was released and its drain confirmed. `unconfirmed`: anything
 * the supervisor could not confirm (see {@link UNCONFIRMED_SPAWN_FAILURES})
 * or an error that is not the supervisor's; the folder then stays.
 */
export function classifyManagedTerminalSpawnError(
  error: unknown,
): 'no_terminal' | 'unconfirmed' {
  if (!(error instanceof TerminalHostRequestError)) return 'unconfirmed';
  const { code, message } = error.error;
  if (code !== 'failed') return 'no_terminal';
  return UNCONFIRMED_SPAWN_FAILURES.includes(message) ||
    message.startsWith(UNCONFIRMED_SPAWN_FAILURE_PREFIX)
    ? 'unconfirmed'
    : 'no_terminal';
}

export function createDaemonTerminalRuntime(
  options: DaemonTerminalOptions,
): DaemonTerminalRuntime {
  const platform = hostOperatingSystem() ?? undefined;
  // Each supervisor owns its verified process-group reaper (CAN-9909 #14863),
  // so no host's pid bookkeeping can touch another's; stop drains them all.
  const reapers: ReturnType<typeof createVerifiedTerminalProcessGroupReaper>[] =
    [];
  const createSupervisor = (label: string): TerminalHostSupervisor => {
    const reaper = createVerifiedTerminalProcessGroupReaper({
      ...(platform && { platform }),
      log: (message) => options.log?.(message, {}),
    });
    reapers.push(reaper);
    return new TerminalHostSupervisor({
      ...(platform && { platform }),
      launch: (): TerminalHostProcess =>
        accountExecutionHost(
          options.accounting,
          options.hosts.launch({
            entry: DAEMON_TERMINAL_HOST_ENTRY,
            serviceName: label,
            budget: DAEMON_TERMINAL_HOST_BUDGET,
          }),
          {
            family: 'terminal',
            label,
            groupId: 'terminal',
            kind: 'terminal',
          },
        ),
      ownProcessGroup: (pid, members): void => reaper.own(pid, members),
      releaseProcessGroup: (pid): void => reaper.release(pid),
      killProcessGroup: (pid): void => {
        void reaper.kill(pid);
      },
      onHostExit: ({ code, lost, expected }): void => {
        if (!expected && lost.length > 0)
          options.onHostLost?.({ code, lost: lost.length });
      },
    });
  };
  const supervisor = createSupervisor('Terminal host');
  // Owner-only daemon Claude worker PTYs (CAN-9909 B4) run on private
  // supervisors, never visible to interface-facing
  // worker.terminal.{list,get,attach,write,resize,kill}; hosts start lazily
  // on first spawn. On Windows each worker spawn gets its own host: the
  // supervisor retires a host whose cancelled create was drained (reparented
  // descendants can outlive taskkill inside its Job Object), and a shared
  // host would take every other worker's terminal with it.
  const isolateManagedHosts =
    options.isolateManagedTerminalHosts ?? platform === 'win32';
  const sharedManagedSupervisor = createSupervisor(
    'Claude worker terminal host',
  );
  const isolatedManagedSupervisors = new Set<TerminalHostSupervisor>();
  const managedByTerminal = new Map<string, TerminalHostSupervisor>();
  const managedSupervisorFor = (terminalId: string): TerminalHostSupervisor =>
    managedByTerminal.get(terminalId) ?? sharedManagedSupervisor;
  // The one writer of every worktree terminal record (CAN-7051): in this
  // module, never in the PTY host, which only reports.
  const authority = new TerminalRecordAuthority({
    repository: new TerminalRecordRepository({
      dataRoot: options.dataRoot,
      flushDirectorySync: options.flushDirectorySync,
      ...(options.log && { log: options.log }),
    }),
    ...(options.log && { log: options.log }),
  });
  const outputProgress = new Map<
    TerminalRecordRegistration,
    { nextOffset: number }
  >();
  let recordWritesFenced = false;
  let fenceExitFailed = false;
  // Even history reads can retry attribution and schedule installs. Only the
  // lifecycle's final flush and disposal may bypass this admission fence.
  const activeRecord = (): TerminalRecordAuthority | null =>
    recordWritesFenced ? null : authority;
  const unsubscribeReports = supervisor.onReport((report, registration) => {
    if (report.type !== 'output') return;
    const record = activeRecord();
    if (!record || registration === undefined) return;
    const progress = outputProgress.get(registration);
    if (!progress) return;
    const fromOffset = report.toOffset - report.data.byteLength;
    if (fromOffset !== progress.nextOffset)
      record.output(registration, TRUNCATION_MARKER_BYTES);
    progress.nextOffset = report.toOffset;
    record.output(registration, report.data);
  });
  const recordExit = (
    registration: TerminalRecordRegistration,
    exitCode: number | null,
    signal: string | null,
    confirmedOffset?: number,
  ): void => {
    const progress = outputProgress.get(registration);
    if (!progress) return;
    // Only the host's own PTY exit confirms its final offset; it reports every
    // byte before that exit. Any other end may have lost output.
    if (confirmedOffset === undefined || confirmedOffset > progress.nextOffset)
      authority.output(registration, TRUNCATION_MARKER_BYTES);
    outputProgress.delete(registration);
    authority.exited(registration, exitCode, signal);
  };
  const unsubscribeExit = supervisor.onEvent((event, registration) => {
    if (event.type !== 'exit') return;
    const record = activeRecord();
    if (!record || registration === undefined) return;
    recordExit(registration, event.exitCode, event.signal, event.outputOffset);
  });
  const fenceRecordWrites = (): void => {
    if (recordWritesFenced) return;
    recordWritesFenced = true;
    // No later host exit can reach the record after this admission fence.
    for (const {
      registration,
      exitCode,
      signal,
    } of supervisor.pendingRecordExits()) {
      if (!outputProgress.has(registration)) continue;
      try {
        recordExit(registration, exitCode, signal);
      } catch {
        // Finish fencing every lifetime; phase 6 reports the durability failure.
        fenceExitFailed = true;
      }
    }
    unsubscribeReports();
    unsubscribeExit();
    outputProgress.clear();
  };
  const validateTarget = (target: {
    projectId: string;
    worktreeId?: string;
  }): void => {
    if (target.worktreeId === undefined)
      terminalRecordProjectDir(options.dataRoot, target.projectId);
    else
      terminalRecordDir(options.dataRoot, target.projectId, target.worktreeId);
  };
  const terminalHandlers = createWorkerTerminalHandlers({
    supervisor,
    ...(options.launchEnvironment && {
      launchEnvironment: options.launchEnvironment,
    }),
    record: {
      attribute: (attribution): TerminalRecordRegistration | undefined =>
        activeRecord()?.attribute(attribution),
      restoreHistoryTail: (
        client,
        terminalId,
        maxChars,
      ): { scrollback: string; signal: string | null } | null =>
        activeRecord()?.restoreHistoryTail(client, terminalId, maxChars) ??
        null,
    },
    validateRecordTarget: validateTarget,
    onOutputStart: (_terminal, fromOffset, registration): void => {
      if (!activeRecord()) return;
      outputProgress.set(registration, { nextOffset: fromOffset });
    },
    ...(options.log && { log: options.log }),
    resolveRoot: async (scope, rootId) => {
      let root;
      try {
        const catalog = await readFilesystemScope(
          scope,
          await options.resolveScope(scope, 'roots'),
          'roots',
        );
        root = catalog.byId.get(rootId);
      } catch (error) {
        // A catalog the system refused to read is not a missing directory.
        if (isFilesystemSnapshotUnavailable(error))
          throw filesystemSnapshotFailure(error);
        throw rootNotFound();
      }
      if (!root || root.kind === 'attachments') throw rootNotFound();
      return root.absolutePath;
    },
  });
  // Record failures are the caller's to retry: an `apply` outcome is then
  // unknown, and its producer keeps the batch.
  const recorded = <T>(run: () => T): Promise<T> => {
    try {
      return Promise.resolve(run());
    } catch (error) {
      if (error instanceof CanopyOperationError) return Promise.reject(error);
      options.log?.('Terminal record operation failed', {
        name: error instanceof Error ? error.name : 'error',
      });
      return Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The terminal record is unavailable.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        }),
      );
    }
  };
  const recordOperation = <T>(
    run: (record: TerminalRecordAuthority) => T,
  ): Promise<T> =>
    recorded(() => {
      const record = activeRecord();
      if (!record)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The terminal record is unavailable.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        });
      return run(record);
    });
  // Only deliberate, side-effect-free input checks are permanent failures.
  // Authority execution may already have published: retain same-request retry.
  const preflight = <T>(
    validate: () => void,
    run: (record: TerminalRecordAuthority) => T,
  ): Promise<T> => {
    try {
      validate();
    } catch {
      return Promise.reject(
        new CanopyOperationError({
          kind: 'invalid_argument',
          message:
            "Couldn't use this terminal record request. Check its IDs and layout keys.",
          retry: { kind: 'never' },
        }),
      );
    }
    return recordOperation(run);
  };
  const module = defineRuntimeModule({
    name: 'worker.terminal',
    plane: 'worker',
    services: [
      {
        name: 'worker.terminal.host',
        plane: 'worker',
        stop: {
          5: async (signal): Promise<void> => {
            // A phase timeout advances shutdown without awaiting this hook.
            // Fence synchronously on abort, before flush can release ownership.
            signal.addEventListener('abort', fenceRecordWrites, { once: true });
            if (signal.aborted) fenceRecordWrites();
            try {
              await Promise.allSettled(
                [
                  supervisor,
                  sharedManagedSupervisor,
                  ...isolatedManagedSupervisors,
                ].map((each) => each.stop(signal)),
              );
            } finally {
              fenceRecordWrites();
              signal.removeEventListener('abort', fenceRecordWrites);
            }
            try {
              await options.hosts.shutdown();
            } finally {
              await Promise.all(
                reapers.map((reaper) => reaper.drainPendingKills()),
              );
            }
            await options.shutdown?.();
          },
        },
      },
      {
        // Phase 5 drained the host or fenced reports at its deadline.
        // Install every accepted report, even when host drain was unconfirmed.
        name: 'worker.terminal.record',
        plane: 'worker',
        stop: {
          6: (): Promise<void> => {
            fenceRecordWrites();
            return recorded(() => {
              authority.finalFlushSync();
              if (fenceExitFailed)
                throw new Error('Terminal record shutdown exits failed.');
            });
          },
          // A failed final flush must not leave background publication retries.
          7: (): void => {
            fenceRecordWrites();
            authority.dispose();
          },
        },
      },
    ],
    definitions: DAEMON_TERMINAL_DEFINITIONS,
    handlers: {
      queries: {
        ...terminalHandlers.queries,
        'worker.terminal.record.history.read': (params) =>
          preflight(
            () => validateTarget(params.client),
            (record) => record.historyRead(params),
          ),
      },
      instructions: {
        ...terminalHandlers.instructions,
        'worker.terminal.record.open': (params) =>
          preflight(
            () => validateTarget(params.client),
            (record) => record.open(params.client),
          ),
        'worker.terminal.record.apply': (params) =>
          preflight(
            () => {
              validateTarget(params.client);
              const component = (value: string): string =>
                value.replace(/%/g, '%25').replace(/\//g, '%2F');
              const producer = `${component(params.producer.id)}/${component(params.producer.runId)}`;
              if (
                producer.length >
                WORKER_TERMINAL_RECORD_WATERMARK_KEY_MAX_LENGTH
              )
                throw new Error(
                  'The terminal producer watermark key is too long.',
                );
              for (const op of params.ops)
                validateTerminalRecordOp(op, params.client);
            },
            (record) => record.apply(params),
          ),
        'worker.terminal.record.shutdown': (params) =>
          recordOperation((record) => record.shutdown(params.signal)),
        'worker.terminal.record.retire': (params) =>
          preflight(
            () => {
              validateTarget(params);
              for (const worktreeId of params.worktreeIds ?? [])
                validateTarget({ projectId: params.projectId, worktreeId });
            },
            (record) => record.retire(params),
          ),
      },
      streams: terminalHandlers.streams,
    },
    schemaRevisions: WORKER_TERMINAL_SCHEMA_REVISIONS,
  });

  const managed: DaemonManagedTerminalPort = {
    async spawn(request): Promise<{
      readonly terminalId: string;
      readonly unsubscribeExit?: () => void;
    }> {
      if (request.signal?.aborted) {
        throw new TerminalHostRequestError({
          code: 'unavailable',
          message: ABORTED_CREATE_MESSAGE,
        });
      }
      const launch: TerminalHostLaunch = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        root: request.cwd,
        cwd: request.cwd,
        environment: { ...request.env },
        exactEnvironment: true,
        shell: {
          shell: request.executable,
          args: [...request.args],
          shellBasename: basename(request.executable),
        },
        managedCommand: {
          executable: request.executable,
          args: [...request.args],
          title: request.title,
          kind: 'claude-worker',
          focusOnSpawn: false,
          ...(request.chatId !== undefined && { chatId: request.chatId }),
          ...(request.sessionKey !== undefined && {
            sessionKey: request.sessionKey,
          }),
        },
        persist: false,
      };
      let unsubscribeExit: (() => void) | undefined;
      const managedSupervisor = isolateManagedHosts
        ? createSupervisor('Claude worker terminal host')
        : sharedManagedSupervisor;
      if (isolateManagedHosts)
        isolatedManagedSupervisors.add(managedSupervisor);
      // An isolated host idles out on its own once its terminal is gone; the
      // runtime only drops its reference when that terminal exits.
      const forget = (terminalId?: string): void => {
        if (terminalId !== undefined) managedByTerminal.delete(terminalId);
        if (isolateManagedHosts)
          isolatedManagedSupervisors.delete(managedSupervisor);
      };
      let created: TerminalHostTerminal;
      try {
        created = await managedSupervisor.create(
          launch,
          request.cols ?? 120,
          request.rows ?? 40,
          // Runs before held reports and exits arrive, so neither the
          // caller's exit listener nor the host bookkeeping misses an exit.
          (terminal): void => {
            const targetId = terminal.session.id;
            managedByTerminal.set(targetId, managedSupervisor);
            const stopTracking = managedSupervisor.onEvent((event) => {
              if (event.type !== 'exit' || event.terminalId !== targetId)
                return;
              stopTracking();
              forget(targetId);
            });
            const onExit = request.onExit;
            if (!onExit) return;
            unsubscribeExit = managedSupervisor.onEvent((event) => {
              if (event.type !== 'exit' || event.terminalId !== targetId)
                return;
              onExit({ exitCode: event.exitCode, signal: event.signal });
            });
          },
          request.signal,
        );
      } catch (error) {
        forget();
        throw error;
      }
      return {
        terminalId: created.session.id,
        ...(unsubscribeExit && { unsubscribeExit }),
      };
    },
    async kill(
      terminalId: string,
      signal: string = TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
    ): Promise<void> {
      await managedSupervisorFor(terminalId).kill(terminalId, signal);
    },
    async release(
      terminalId: string,
      signal: string = TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
    ): Promise<void> {
      await managedSupervisorFor(terminalId).release(terminalId, signal);
    },
    classifySpawnError: classifyManagedTerminalSpawnError,
    onExit(terminalId, listener): () => void {
      return managedSupervisorFor(terminalId).onEvent((event) => {
        if (event.type !== 'exit' || event.terminalId !== terminalId) return;
        listener({ exitCode: event.exitCode, signal: event.signal });
      });
    },
  };

  return { module, managed };
}

export function createDaemonTerminalModule(
  options: DaemonTerminalOptions,
): RuntimeModule {
  return createDaemonTerminalRuntime(options).module;
}
