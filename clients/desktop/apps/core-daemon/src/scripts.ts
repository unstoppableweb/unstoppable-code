import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { stripAmbientGitHubTokens } from './execution-hosts';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import {
  buildCmdCommandLine,
  findExecutableOnPath,
  resolveWindowsGitBash,
} from '@canopy/core-platform/windows-shells';
import {
  defineRuntimeModule,
  type PlatformExecutionProcessServices,
  type PlatformOperatingSystem,
  type PlatformSupervisionServices,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  filesystemSnapshotFailure,
  isFilesystemSnapshotUnavailable,
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { refusingExecutionSecretSource } from '@canopy/core-runtime/node/execution-secrets';
import {
  evaluateDaemonStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  createWorkerScriptHandlers,
  isScriptRunChildProven,
  ScriptExecutionWorker,
  scriptContextDirectory,
  scriptContextUnavailableError,
  scriptRunFileStem,
  type ScriptExecutionWorkerHost,
  type ScriptProcessHost,
  type ScriptRunLogStore,
  type ScriptRunWriter,
  type ScriptRunChild,
  type ScriptRunChildReap,
  type ScriptRunChildStop,
  type ScriptRunGroupListing,
  type ScriptRunGroupStop,
  type ScriptRunWriterFence,
  type ScriptRunWriterState,
  stopScriptRunChild,
  listScriptRunGroup,
  forceStopScriptRunGroup,
  identifyScriptRunChild,
  reapScriptRunChild,
} from '@canopy/core-runtime/node/script/execution';
import { createWorkerScriptStreamHandlers } from '@canopy/core-runtime/node/script/execution/output-stream';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  CORE_WORKTREE_SETUP_INSTRUCTIONS,
  WORKER_SCRIPT_GRANTS,
  WORKER_SCRIPT_INSTRUCTION_DEFINITIONS,
  WORKER_SCRIPT_QUERY_DEFINITIONS,
  WORKER_SCRIPT_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreWorktreeSetupCancelParams,
} from '@canopy/protocol/canopy-core';
import type { DaemonExecutionAccounting } from './execution';
import { createDaemonScriptProcessHost } from './script-processes';

/** Every `worker.script.*` operation the daemon serves (CAN-5087). */
export const DAEMON_SCRIPT_DEFINITIONS = {
  queries: WORKER_SCRIPT_QUERY_DEFINITIONS,
  instructions: WORKER_SCRIPT_INSTRUCTION_DEFINITIONS,
  streams: WORKER_SCRIPT_STREAM_DEFINITIONS,
};

/** The caller a daemon-internal service, such as CAN-4737's worktree setup, runs scripts as. */
export function daemonScriptCoreCaller(
  authorityId: string,
): CanopyCallerDescriptor {
  return {
    principalId: 'core',
    clientInstanceId: 'daemon-core:scripts',
    authorityId,
    interfaceKind: 'daemon',
    grants: [WORKER_SCRIPT_GRANTS.execute, WORKER_SCRIPT_GRANTS.read],
  };
}

export interface DaemonScriptOptions {
  readonly os: PlatformOperatingSystem;
  readonly authorityId: string;
  readonly canonicalDataRoot: string;
  /** The daemon's own environment snapshot; a run without `_execution` gets it. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly resolveScope: FilesystemScopeResolver;
  readonly processes: PlatformExecutionProcessServices;
  readonly supervision: Pick<
    PlatformSupervisionServices,
    | 'inspectProcess'
    | 'identifyProcess'
    | 'listProcessGroup'
    | 'terminateIdentifiedProcess'
  >;
  readonly accounting?: DaemonExecutionAccounting;
  /** The rows run-log writes are checked against; the compiled manifest by default. */
  readonly ownership?: readonly StorageOwnershipRow[];
}

function stringEntries(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment))
    if (typeof value === 'string') entries[key] = value;
  return entries;
}

/** The account's login shell from the user database, when it has one. */
function accountShell(): string | undefined {
  try {
    return userInfo().shell ?? undefined;
  } catch {
    // No user database entry, as in some containers.
    return undefined;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function writeFileAtomically(path: string, text: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  try {
    const handle = await open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // The rename is in place; a directory sync is best effort.
  }
}

/**
 * The daemon's script run writer fence (CAN-5087), which also identifies a
 * script's process as it starts and reaps it after a restart only when its
 * PID, process group, start identity and executable path all match what the
 * OS reports now (CAN-6482); exported for tests.
 */
export function daemonScriptRunWriterFence(
  supervision: Pick<
    PlatformSupervisionServices,
    | 'inspectProcess'
    | 'identifyProcess'
    | 'listProcessGroup'
    | 'terminateIdentifiedProcess'
  >,
): ScriptRunWriterFence {
  let self: Promise<ScriptRunWriter | null> | undefined;
  return {
    spawner: 'daemon',
    self: (): Promise<ScriptRunWriter | null> => {
      self ??= supervision
        .inspectProcess({ pid: process.pid })
        .then((found) =>
          found.state === 'running'
            ? { pid: process.pid, startIdentity: found.startIdentity }
            : null,
        );
      return self;
    },
    inspect: async (writer): Promise<ScriptRunWriterState> => {
      try {
        const found = await supervision.inspectProcess({ pid: writer.pid });
        if (found.state === 'running')
          return found.startIdentity === writer.startIdentity
            ? 'running'
            : 'gone';
        return found.state === 'absent' ? 'gone' : 'unverifiable';
      } catch {
        return 'unverifiable';
      }
    },
    identifyChild: (pid): Promise<ScriptRunChild | null> =>
      identifyScriptRunChild(pid, supervision),
    reapChild: (child, options): Promise<ScriptRunChildReap> =>
      reapScriptRunChild(child, options, supervision),
    // Never a signal by PID alone (CAN-7520).
    refusesUnidentifiedStop: true,
    // A Stop ends only a run the daemon started.
    stopOwnership: 'own',
    // A Windows record is identified by its start identity (CAN-9905).
    stopChild: (child, mode): Promise<ScriptRunChildStop> =>
      isScriptRunChildProven(child)
        ? stopScriptRunChild({ child, mode, supervision })
        : Promise.resolve('unverifiable'),
    listGroup: (child, runStartedAtMs, runId): Promise<ScriptRunGroupListing> =>
      listScriptRunGroup({ child, runStartedAtMs, runId, supervision }),
    stopGroup: (
      child,
      runStartedAtMs,
      runId,
      members,
    ): Promise<ScriptRunGroupStop> =>
      forceStopScriptRunGroup({
        child,
        runStartedAtMs,
        runId,
        members,
        supervision,
      }),
  };
}

/**
 * The shared process and shell runner host for daemon-executed shell commands
 * (used by both `worker.script.*` and `core.initiatedWork.hookRun.*`).
 */
export function createDaemonScriptProcessRunnerHost(options: {
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly processes: PlatformExecutionProcessServices;
  readonly accounting?: DaemonExecutionAccounting;
}): ScriptProcessHost {
  const processes = createDaemonScriptProcessHost({
    processes: options.processes,
    ...(options.accounting && { accounting: options.accounting }),
  });
  return {
    platform: () => options.os,
    // Windows: cmd, PowerShell and Git Bash, resolved as Electron main does (CAN-5091).
    windowsGitBash: () =>
      options.os === 'win32'
        ? resolveWindowsGitBash(options.environment)
        : null,
    comSpec: () => options.environment.ComSpec ?? options.environment.COMSPEC,
    cmdCommandLine: (scriptPath) => buildCmdCommandLine(scriptPath),
    loginShell: () => {
      if (options.os === 'win32') return undefined;
      // launchd starts the daemon without SHELL; the account still names one.
      const shell = options.environment.SHELL ?? accountShell();
      return shell !== undefined && isAbsolute(shell) ? shell : undefined;
    },
    // The daemon's own PATH is filtered to system folders on Windows; a run's
    // PATH is the user's, so a user-installed pwsh.exe is found there.
    findExecutableInEnvironment: (name, environment) =>
      options.os === 'win32'
        ? findExecutableOnPath(name, {
            os: 'win32',
            pathEnv: environment.PATH ?? environment.Path ?? '',
            ...(environment.PATHEXT !== undefined && {
              pathExt: environment.PATHEXT,
            }),
          })
        : null,
    findExecutable: (name) => {
      if (options.os === 'win32')
        return findExecutableOnPath(name, {
          os: 'win32',
          pathEnv: options.environment.PATH ?? options.environment.Path ?? '',
          ...(options.environment.PATHEXT !== undefined && {
            pathExt: options.environment.PATHEXT,
          }),
        });
      if (isAbsolute(name)) return isExecutableFile(name) ? name : null;
      for (const directory of (options.environment.PATH ?? '').split(':')) {
        if (directory === '') continue;
        const candidate = join(directory, name);
        if (isExecutableFile(candidate)) return candidate;
      }
      return null;
    },
    spawn: processes.spawn,
    prepareLaunch: processes.prepareLaunch,
    lowerPriority: processes.lowerPriority,
    drainOwnedProcess: processes.drainOwnedProcess,
    registerProcess: processes.registerProcess,
  };
}

/** The trusted host of the daemon's script worker; exported for tests. */
export function createDaemonScriptHost(
  options: DaemonScriptOptions,
): ScriptExecutionWorkerHost {
  return {
    ...createDaemonScriptProcessRunnerHost(options),
    secrets: refusingExecutionSecretSource,
    authorityId: options.authorityId,
    targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
    logPaths: {
      runDir: (projectId, worktreeId): string => {
        validateId(projectId, 'workspace id');
        validateId(worktreeId, 'worktree id');
        return join(
          options.canonicalDataRoot,
          'workspaces',
          projectId,
          'script-runs',
          // Electron main names a run folder by the worktree's storage key.
          worktreeStorageKey(projectId, worktreeId),
        );
      },
      fileStem: scriptRunFileStem,
    },
    logFiles: { writeFileAtomically },
    writerFence: daemonScriptRunWriterFence(options.supervision),
    // Electron main writes the same run logs under the same lock (CAN-5839).
    // Every write enters it, so it is the daemon's one check of `script_runs`
    // (CAN-8965); a section that only reads the logs is not checked.
    logLock: {
      run: (runDir, work, access) => {
        const locked = (): ReturnType<typeof work> =>
          withW5ProcessFileLocks(
            [runDir],
            { dataRoot: options.canonicalDataRoot },
            work,
          );
        if (access === 'read') return locked();
        const decision = evaluateDaemonStorageWrite(
          'script_runs',
          options.ownership ?? STORAGE_OWNERSHIP,
          options.os,
        );
        return decision.allowed
          ? locked()
          : Promise.reject(
              new StorageWriteRefusedError(
                'script_runs',
                'daemon',
                decision.reason,
              ),
            );
      },
    },
    resolvePlace: async (scope, context, _secrets, execution) => {
      // The daemon has no automation home, and shared-container runs are
      // retired (CAN-10121).
      if (
        context.kind === 'automation-home' ||
        context.kind === 'shared-container'
      )
        throw scriptContextUnavailableError();
      const { workspaceId, worktreeId } = scope;
      try {
        validateId(workspaceId, 'workspace id');
        validateId(worktreeId, 'worktree id');
      } catch {
        throw scriptContextUnavailableError();
      }
      const workspaceScope = { workspaceId, worktreeId };
      let cwd: string | null;
      try {
        const catalog = await readFilesystemScope(
          workspaceScope,
          await options.resolveScope(workspaceScope, 'roots'),
          'roots',
        );
        cwd = scriptContextDirectory(catalog, workspaceScope, context);
      } catch (error) {
        // A catalog the system refused to read is not a missing checkout.
        if (isFilesystemSnapshotUnavailable(error))
          throw filesystemSnapshotFailure(error);
        throw scriptContextUnavailableError();
      }
      if (cwd === null) throw scriptContextUnavailableError();
      // `_secrets` is always empty: the refusing source refuses any binding
      // before the place is resolved.
      return {
        cwd,
        env: execution
          ? { ...execution.childEnvironment }
          : stringEntries(stripAmbientGitHubTokens(options.environment)),
      };
    },
  };
}

async function childDirectories(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    try {
      validateId(entry.name, 'directory name');
      return [entry.name];
    } catch {
      return [];
    }
  });
}

/**
 * One pass over every run the daemon's run logs record (CAN-7663), as the
 * daemon starts and before it serves a script read: each is reconciled as a
 * reap, so a proven process a dead core left is ended while get and list
 * never signal. A worktree that fails is logged and the pass carries on;
 * exported for tests.
 */
export async function reapInterruptedScriptRuns(options: {
  readonly canonicalDataRoot: string;
  readonly logs: Pick<ScriptRunLogStore, 'reapRuns'>;
  readonly log?: (line: string) => void;
  readonly signal?: AbortSignal;
}): Promise<{ checked: number; failed: number }> {
  const log =
    options.log ??
    ((line: string): void => {
      process.stderr.write(line);
    });
  const totals = { checked: 0, failed: 0 };
  const workspaces = join(options.canonicalDataRoot, 'workspaces');
  for (const projectId of await childDirectories(workspaces)) {
    const runs = join(workspaces, projectId, 'script-runs');
    for (const worktreeId of await childDirectories(runs)) {
      if (options.signal?.aborted) return totals;
      const place = `${projectId}/${worktreeId}`;
      try {
        const pass = await options.logs.reapRuns({ projectId, worktreeId });
        totals.checked += pass.checked;
        totals.failed += pass.failed.length;
        for (const file of pass.failed)
          log(`[worker.script] start-up reap skipped ${place}/${file}\n`);
      } catch (error) {
        totals.failed += 1;
        log(
          `[worker.script] start-up reap skipped ${place}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  }
  return totals;
}

/** The daemon's script worker, which the scripts module and the setup cancel share. */
export function createDaemonScriptWorker(
  options: DaemonScriptOptions,
): ScriptExecutionWorker {
  return new ScriptExecutionWorker(createDaemonScriptHost(options));
}

/**
 * `worker.script.*` over a script worker in this process (CAN-5087). Runs are
 * detached from their requests: a run ends on a cancel from any leased
 * client, its timeout, or this module's phase 5 stop, which drains every run.
 * Runs hold no keep-alive obligation (D6), so an orphaned run ends at the
 * latest when the daemon idle-stops.
 */
export function createDaemonScriptModule(
  options: DaemonScriptOptions,
  /** Shared with the setup cancel, which drains this worker's runs. */
  worker = createDaemonScriptWorker(options),
): RuntimeModule {
  const handlers = createWorkerScriptHandlers(worker, { detached: true });
  return defineRuntimeModule({
    name: 'worker.script',
    plane: 'worker',
    services: [
      {
        name: 'worker.script.runs',
        plane: 'worker',
        // Before any script read: a dead core's proven processes (CAN-7663).
        start: async (signal): Promise<void> => {
          await reapInterruptedScriptRuns({
            canonicalDataRoot: options.canonicalDataRoot,
            logs: worker.logs,
            signal,
          });
        },
        stop: {
          5: async (): Promise<void> => {
            try {
              await worker.stop();
            } finally {
              await options.processes.shutdown();
            }
          },
        },
      },
    ],
    definitions: DAEMON_SCRIPT_DEFINITIONS,
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: createWorkerScriptStreamHandlers(worker),
    },
  });
}

const SETUP_SCRIPT_ROLES: ReadonlySet<string> = new Set([
  'before-setup',
  'setup',
  'after-setup',
]);

/** Setup work, as Electron main's setup cancel names it: by invocation or by the script's setup role. */
function isSetupRun(run: {
  readonly invocation?: string;
  readonly script?: { readonly lifecycle: string };
}): boolean {
  return (
    run.invocation === 'automatic-setup' ||
    run.invocation === 'workspace-lifecycle' ||
    (run.script !== undefined && SETUP_SCRIPT_ROLES.has(run.script.lifecycle))
  );
}

/**
 * The daemon's half of `core.worktree.setup.cancel` (CAN-4737): drains every
 * run of each script key the worktree's setup work holds, starting or live
 * in this worker or in its run log, settled rows included, since a later
 * manual run of a key can hide a live setup run. It settles once each run's
 * process tree has exited, and rejects after all settle if any drain failed.
 * Electron main runs the setup sequence until C1, so there is no preparation
 * to cancel here yet.
 */
export async function cancelDaemonWorktreeSetup(
  worker: ScriptExecutionWorker,
  target: CoreWorktreeSetupCancelParams,
  /** Whether the caller has given up; checked once the log is read. */
  expired: () => boolean = (): boolean => false,
): Promise<void> {
  const scope = {
    workspaceId: target.workspaceId,
    worktreeId: target.worktreeId,
  };
  const { runs } = await worker.list({ scope, tailLines: 0 });
  // Past its deadline the caller's send fence may be down, so a run admitted
  // since could be drained; the keys are drained synchronously from here.
  if (expired()) return;
  // Read after the log, so a run that went live during the read is drained
  // even if its first log write failed. A run still starting may be in
  // neither yet (CAN-9997); a run leaves `startingRuns` as the registry takes
  // it, so together they hold every run in flight.
  const live = [
    ...worker.startingRuns(),
    ...worker.registry
      .list()
      .filter((tracking) => (tracking.kind ?? 'script') === 'script'),
  ]
    .filter(
      (run) =>
        run.projectId === target.workspaceId &&
        run.worktreeId === target.worktreeId &&
        isSetupRun(run),
    )
    .map(({ scriptKey }) => scriptKey);
  const logged = runs
    .filter(({ execution }) => isSetupRun(execution))
    .map(({ execution }) => execution.script.scriptKey);
  const drains = await Promise.allSettled(
    Array.from(new Set([...live, ...logged]), (scriptKey) =>
      worker.cancel({ scope, scriptKey, drain: true }),
    ),
  );
  const failed = drains.find((drain) => drain.status === 'rejected');
  if (failed) throw failed.reason;
}

export const DAEMON_WORKTREE_SETUP_OPERATIONS: readonly string[] = [
  'core.worktree.setup.cancel',
];

/**
 * `core.worktree.setup.cancel` over the daemon's script worker (CAN-4737).
 * It needs `core.worktree.write`, which the daemon grants the launching
 * desktop's proven peer only, never a window, the bridge or the CLI, so
 * compose it only where that grant is issued.
 */
export function createDaemonWorktreeSetupModule(
  worker: ScriptExecutionWorker,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.worktree.setup',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_WORKTREE_SETUP_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.worktree.setup.cancel': async (params, context) => {
          const deadlineAt =
            context.metadata.deadlineAt === undefined
              ? undefined
              : Date.parse(context.metadata.deadlineAt);
          // The dispatcher's deadline timer can fire late, so the clock is read too.
          await cancelDaemonWorktreeSetup(
            worker,
            params,
            () =>
              context.signal.aborted ||
              (deadlineAt !== undefined && Date.now() >= deadlineAt),
          );
          return {};
        },
      },
      streams: {},
    },
  });
}
