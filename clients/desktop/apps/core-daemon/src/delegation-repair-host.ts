/**
 * CAN-9909 S4 R1: the startup stream repair job on the daemon, only when the
 * rows name it for both rows; otherwise it installs nothing.
 */
import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { RuntimeModule, RuntimeService } from '@canopy/core-runtime';
import {
  installStartupStreamRepairHostPorts,
  StartupStreamRepairHostPortsConflictError,
  type StartupStreamRepairHostPorts,
} from '@canopy/core-runtime/node/agent/delegation-repair/host-ports';
import {
  createStartupStreamRepairJob,
  discoverStartupStreamRepairScopes,
  type StartupStreamRepairJob,
} from '@canopy/core-runtime/node/agent/delegation-repair/startup-stream-repair';
import {
  readStartupStreamRepairState,
  startupStreamRepairCheckpointWriter,
} from '@canopy/core-runtime/node/agent/delegation-repair/startup-stream-repair-checkpoint';
import { w5CommitLogLocation } from '@canopy/core-runtime/node/w5/commit-log/data-root';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { parseWorkEntriesFile } from '@canopy/core-runtime/node/work-entries/codec';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type { DaemonAgentHost } from './agent-host';
import { renameWithRetry, WINDOWS_RENAME_ATTEMPTS } from './chat-host-ports';
import type { DaemonDelegationBrokerHost } from './delegation-broker-host';

/** A manifest's type, as Electron main's workspace config normalizer reads it. */
function manifestType(
  document: Readonly<Record<string, unknown>>,
): WorkspaceType {
  const type = document.type;
  if (type === 'single-repo' || type === 'multi-repo' || type === 'cowork')
    return type;
  return typeof document.repoPath === 'string' ? 'single-repo' : 'multi-repo';
}

/** A synced sibling file renamed over `filePath`, then its folder flushed. */
async function writeFileAtomically(
  filePath: string,
  data: string,
  options: { encoding: 'utf8'; mode: number },
): Promise<void> {
  const temp = join(
    dirname(filePath),
    `.${basename(filePath)}.${randomUUID()}.tmp`,
  );
  try {
    const file = await open(temp, 'wx', options.mode);
    try {
      await file.writeFile(data, options.encoding);
      await file.sync();
    } finally {
      await file.close();
    }
    // The daemon's OS binding, not the delegation host ports, which a scope
    // holds only while its actor or repair runs.
    await renameWithRetry(
      temp,
      filePath,
      hostOperatingSystem() === 'win32' ? WINDOWS_RENAME_ATTEMPTS : 1,
    );
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  // Windows cannot open a folder to flush it.
  if (hostOperatingSystem() === 'win32') return;
  const folder = await open(dirname(filePath), 'r');
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}

/** The job's reads and checkpoint writer over the daemon's data root. */
export function daemonStartupStreamRepairHostPorts(
  dataRoot: string,
): StartupStreamRepairHostPorts {
  const { root } = w5CommitLogLocation(dataRoot);
  const readers = createW5RecordImageReaders({
    root: () => root,
    store: { read: readNodeW5File },
  });
  const index = readers.index(() => undefined);
  const manifests = readers.manifest();
  const worktrees = readers.worktrees((row) => row);
  const ports: StartupStreamRepairHostPorts = {
    readWorkspaceIndex: () => index.read(),
    readWorkspaceConfigDetailed: async (projectId: string) => {
      const read = await manifests.read(projectId);
      return read.authority === 'ok'
        ? { authority: 'ok', config: { type: manifestType(read.document) } }
        : { authority: read.authority, config: { type: 'multi-repo' } };
    },
    readWorkspaceWorktreesDetailed: async (projectId: string) => {
      const read = await worktrees.read(projectId);
      return read.authority === 'ok'
        ? {
            worktrees: read.worktrees,
            authority: read.complete ? 'ok' : 'partial',
          }
        : { worktrees: [], authority: read.authority };
    },
    parseWorkEntriesFile,
    getWorkspaceDir: (projectId: string) => join(root, projectId),
    getAppManagedChatWorkspaceDir: (projectId: string) =>
      join(dataRoot, 'app-workspaces', projectId),
    getAppWorkspacesRootDir: () => join(dataRoot, 'app-workspaces'),
    checkpointPath: () =>
      join(dataRoot, 'delegation-startup-stream-repair.json'),
    writeFileAtomically,
  };
  return Object.freeze(ports);
}

/** Whether the rows hand the daemon both the records and the checkpoint. */
export function daemonRunsStartupStreamRepair(
  rows: readonly StorageOwnershipRow[],
): boolean {
  return (
    evaluateStorageWrite('delegation_records', 'daemon', rows).allowed &&
    evaluateStorageWrite(
      'delegation_startup_stream_repair_checkpoint',
      'daemon',
      rows,
    ).allowed
  );
}

declare const __CANOPY_E2E__: boolean | undefined;

/**
 * Whether this daemon is the compile-time E2E build. Read with a `typeof`
 * guard, so source runs and tests that never define the constant see false,
 * and a shipped daemon (defined false) never consults the E2E switch below.
 */
function isDaemonE2eBuild(): boolean {
  return typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__ === true;
}

/**
 * CAN-9908 fix round 1 (I3): the E2E build's startup stream repair switch,
 * which Electron main forwards to the daemon (electron-daemon-host.ts). As
 * on desktop before the move, an E2E build runs the pass only when the
 * suite opts in, and then logs its completion line.
 */
export const E2E_STARTUP_STREAM_REPAIR_ENV = 'CANOPY_E2E_STARTUP_STREAM_REPAIR';

function e2eStartupStreamRepairOptedIn(): boolean {
  return process.env[E2E_STARTUP_STREAM_REPAIR_ENV] === '1';
}

/**
 * One JSON line on stderr, the daemon's log channel (as its preference log
 * writes): a launcher reading stderr line by line parses every entry.
 */
function log(message: string, context?: unknown): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'info', message, ...(context !== undefined && { details: context }) })}\n`,
  );
}

/**
 * The agent host, starting the repair pass in the background once its own
 * start has finished, and stopping the pass first in its cancel-work stop
 * phase, before the broker actors close. Unchanged where the rows keep the
 * pass with Electron main or the host serves no transcripts.
 */
export function withDaemonDelegationRepair(
  host: DaemonAgentHost,
  options: {
    readonly dataRoot: string;
    readonly ownership: readonly StorageOwnershipRow[];
    readonly brokers: DaemonDelegationBrokerHost;
  },
): DaemonAgentHost {
  if (
    !daemonRunsStartupStreamRepair(options.ownership) ||
    host.delegationTranscriptPort === undefined
  )
    return host;
  const { service } = host;
  let job: StartupStreamRepairJob | undefined;
  let uninstall: (() => void) | undefined;
  let stopping = false;
  const start: RuntimeService['start'] = async (signal) => {
    await service.start?.(signal);
    // Not after an overtaking stop, nor when the chat host refused to start.
    if (
      stopping ||
      signal.aborted ||
      (isDaemonE2eBuild() && !e2eStartupStreamRepairOptedIn()) ||
      !host.delegationTranscriptPort?.({
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: APP_ADVISOR_WORKTREE_ID,
      })
    )
      return;
    const ports = daemonStartupStreamRepairHostPorts(options.dataRoot);
    try {
      uninstall = installStartupStreamRepairHostPorts(ports);
    } catch (error) {
      if (!(error instanceof StartupStreamRepairHostPortsConflictError))
        throw error;
      log('[delegation-startup-repair] skipped: another host holds its ports');
      return;
    }
    job = createStartupStreamRepairJob({
      discover: discoverStartupStreamRepairScopes,
      readRepairCheckpoint: readStartupStreamRepairState,
      writeCheckpoint: startupStreamRepairCheckpointWriter(
        'daemon',
        options.ownership,
      ),
      repairScope: (scope, cutoff) =>
        options.brokers.repairStartupScope(scope, cutoff),
      now: Date.now,
      logMainProcessInfo: log,
      isE2eBuild: isDaemonE2eBuild,
      e2eOptedIn: e2eStartupStreamRepairOptedIn,
    });
    job.start().catch(() => undefined);
  };
  const cancelWork = service.stop?.[3];
  const stop: RuntimeService['stop'] = {
    ...service.stop,
    // Closing the brokers stops the pass's scope at its next check.
    3: async (signal) => {
      stopping = true;
      const stopped = job?.shutdown();
      try {
        await cancelWork?.(signal);
      } finally {
        await stopped;
        uninstall?.();
        uninstall = undefined;
      }
    },
  };
  return {
    ...host,
    service: { ...service, start, stop },
    ...(host.modules && {
      modules: host.modules.map((module) =>
        withChatDeleteHold(module, options.brokers),
      ),
    }),
  };
}

const CHAT_DELETE = 'core.chat.delete';

/**
 * `core.chat.delete` waits out its scope's in-flight startup repair and keeps
 * new ones out until the delete settles (a chat hold keeps the actor).
 */
function withChatDeleteHold(
  module: RuntimeModule,
  brokers: DaemonDelegationBrokerHost,
): RuntimeModule {
  const remove = module.handlers.instructions[CHAT_DELETE];
  if (!remove) return module;
  const instructions: RuntimeModule['handlers']['instructions'] = {
    ...module.handlers.instructions,
    [CHAT_DELETE]: async (params, context) => {
      const release =
        typeof params === 'object' &&
        params !== null &&
        'projectId' in params &&
        'worktreeId' in params &&
        typeof params.projectId === 'string' &&
        typeof params.worktreeId === 'string'
          ? await brokers.holdScope(
              { projectId: params.projectId, worktreeId: params.worktreeId },
              true,
            )
          : undefined;
      try {
        // A request that expired while waiting commits nothing.
        context.signal.throwIfAborted();
        return await remove(params, context);
      } finally {
        release?.();
      }
    },
  };
  return { ...module, handlers: { ...module.handlers, instructions } };
}
