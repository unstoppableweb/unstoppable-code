import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { stripAmbientGitHubTokens } from './execution-hosts';
import { scriptRunsCleaned, trackScriptRunCleanup } from './script-run-cleanup';
import { withW5ProcessFileLocks } from '@canopy/core-platform/w5-process-file-lock';
import {
  buildCmdCommandLine,
  findExecutableOnPath,
  resolveWindowsGitBash,
} from '@canopy/core-platform/windows-shells';
import {
  canopyCancelledError,
  canopyDeadlineExceededError,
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
import type { DaemonWorktreeSetups } from './worktree-setup';

export const DAEMON_SCRIPT_DEFINITIONS = {
  queries: WORKER_SCRIPT_QUERY_DEFINITIONS,
  instructions: WORKER_SCRIPT_INSTRUCTION_DEFINITIONS,
  streams: WORKER_SCRIPT_STREAM_DEFINITIONS,
};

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

function accountShell(): string | undefined {
  try {
    return userInfo().shell ?? undefined;
  } catch {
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
  } catch {}
}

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
    refusesUnidentifiedStop: true,
    stopOwnership: 'own',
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
    windowsGitBash: () =>
      options.os === 'win32'
        ? resolveWindowsGitBash(options.environment)
        : null,
    comSpec: () => options.environment.ComSpec ?? options.environment.COMSPEC,
    cmdCommandLine: (scriptPath) => buildCmdCommandLine(scriptPath),
    loginShell: () => {
      if (options.os === 'win32') return undefined;
      const shell = options.environment.SHELL ?? accountShell();
      return shell !== undefined && isAbsolute(shell) ? shell : undefined;
    },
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
          worktreeStorageKey(projectId, worktreeId),
        );
      },
      fileStem: scriptRunFileStem,
    },
    logFiles: { writeFileAtomically },
    writerFence: daemonScriptRunWriterFence(options.supervision),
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
      await scriptRunsCleaned(options.canonicalDataRoot);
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
        if (isFilesystemSnapshotUnavailable(error))
          throw filesystemSnapshotFailure(error);
        throw scriptContextUnavailableError();
      }
      if (cwd === null) throw scriptContextUnavailableError();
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

const workerDataRoots = new WeakMap<ScriptExecutionWorker, string>();

export function createDaemonScriptWorker(
  options: DaemonScriptOptions,
): ScriptExecutionWorker {
  const worker = new ScriptExecutionWorker(createDaemonScriptHost(options));
  workerDataRoots.set(worker, options.canonicalDataRoot);
  return worker;
}

export function createDaemonScriptModule(
  options: DaemonScriptOptions,
  worker = createDaemonScriptWorker(options),
): RuntimeModule {
  const handlers = createWorkerScriptHandlers(worker, { detached: true });
  const streams = createWorkerScriptStreamHandlers(worker);
  const { canonicalDataRoot } = options;
  let cleanup: Promise<void> | undefined;
  const cleaned = (): Promise<void> => scriptRunsCleaned(canonicalDataRoot);
  return defineRuntimeModule({
    name: 'worker.script',
    plane: 'worker',
    services: [
      {
        name: 'worker.script.runs',
        plane: 'worker',
        start: (signal): void => {
          cleanup = trackScriptRunCleanup(
            canonicalDataRoot,
            reapInterruptedScriptRuns({
              canonicalDataRoot,
              logs: worker.logs,
              signal,
            }),
          );
        },
        stop: {
          5: async (): Promise<void> => {
            try {
              await Promise.all([worker.stop(), cleanup]);
            } finally {
              await options.processes.shutdown();
            }
          },
        },
      },
    ],
    definitions: DAEMON_SCRIPT_DEFINITIONS,
    handlers: {
      queries: {
        'worker.script.execution.get': async (params, context) => {
          await cleaned();
          return handlers.queries['worker.script.execution.get'](
            params,
            context,
          );
        },
        'worker.script.execution.groupMembers': async (params, context) => {
          await cleaned();
          return handlers.queries['worker.script.execution.groupMembers'](
            params,
            context,
          );
        },
        'worker.script.execution.list': async (params, context) => {
          await cleaned();
          return handlers.queries['worker.script.execution.list'](
            params,
            context,
          );
        },
      },
      instructions: {
        'worker.script.execute': async (params, context) => {
          await cleaned();
          const { deadlineAt } = context.metadata;
          if (deadlineAt !== undefined && Date.now() >= Date.parse(deadlineAt))
            throw canopyDeadlineExceededError();
          if (context.signal.aborted) throw canopyCancelledError();
          return handlers.instructions['worker.script.execute'](
            params,
            context,
          );
        },
        'worker.script.execution.cancel': async (params, context) => {
          await cleaned();
          return handlers.instructions['worker.script.execution.cancel'](
            params,
            context,
          );
        },
        'worker.script.execution.clear': async (params, context) => {
          await cleaned();
          return handlers.instructions['worker.script.execution.clear'](
            params,
            context,
          );
        },
        'worker.script.execution.stop': async (params, context) => {
          await cleaned();
          return handlers.instructions['worker.script.execution.stop'](
            params,
            context,
          );
        },
      },
      streams: {
        'worker.script.execution.output': async (params, context, sink) => {
          await cleaned();
          return streams['worker.script.execution.output'](
            params,
            context,
            sink,
          );
        },
      },
    },
  });
}

const SETUP_SCRIPT_ROLES: ReadonlySet<string> = new Set([
  'before-setup',
  'setup',
  'after-setup',
]);

export function isSetupRun(run: {
  readonly invocation?: string;
  readonly script?: { readonly lifecycle: string };
}): boolean {
  return (
    run.invocation === 'automatic-setup' ||
    run.invocation === 'workspace-lifecycle' ||
    (run.script !== undefined && SETUP_SCRIPT_ROLES.has(run.script.lifecycle))
  );
}

export async function cancelDaemonWorktreeSetup(
  worker: ScriptExecutionWorker,
  target: CoreWorktreeSetupCancelParams,
  expired: () => boolean = (): boolean => false,
  setups?: Pick<DaemonWorktreeSetups, 'cancel'>,
): Promise<void> {
  const scope = {
    workspaceId: target.workspaceId,
    worktreeId: target.worktreeId,
  };
  const { runs } = await worker.list({ scope, tailLines: 0 });
  if (expired()) return;
  const setup = setups?.cancel(target);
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
  const drains = await Promise.allSettled([
    ...Array.from(new Set([...live, ...logged]), (scriptKey) =>
      worker.cancel({ scope, scriptKey, drain: true }),
    ),
    setup,
  ]);
  const failed = drains.find((drain) => drain.status === 'rejected');
  if (failed) throw failed.reason;
}

export const DAEMON_WORKTREE_SETUP_OPERATIONS: readonly string[] = [
  'core.worktree.setup.cancel',
];

export function createDaemonWorktreeSetupModule(
  worker: ScriptExecutionWorker,
  setups?: Pick<DaemonWorktreeSetups, 'cancel' | 'stop'>,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.worktree.setup',
    plane: 'core',
    ...(setups && {
      services: [
        {
          name: 'core.worktree.setup.runs',
          plane: 'core',
          stop: { 4: (): Promise<void> => setups.stop() },
        },
      ],
    }),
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
          const dataRoot = workerDataRoots.get(worker);
          if (dataRoot !== undefined) await scriptRunsCleaned(dataRoot);
          await cancelDaemonWorktreeSetup(
            worker,
            params,
            () =>
              context.signal.aborted ||
              (deadlineAt !== undefined && Date.now() >= deadlineAt),
            setups,
          );
          return {};
        },
      },
      streams: {},
    },
  });
}
