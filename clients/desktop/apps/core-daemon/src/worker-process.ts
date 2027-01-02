import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
  loadWindowsPipeSecurity,
  type GitReadSelections,
} from '@canopy/core-platform';
import {
  serveLocalWorkerBinding,
  type LocalWorkerBindingServer,
  type PlatformServices,
  type ShutdownReport,
} from '@canopy/core-runtime';
import {
  createFilesystemScopeResolver,
  readNativeRootIdentity,
} from '@canopy/core-runtime/node';
import { createRecordedWorkerGitHosts } from '@canopy/core-runtime/node/git';
import { daemonBotWatchHomes } from './filesystem-watch';
import { withGitHomeCheckouts } from './git-home-checkout';
import { daemonGitRecordFiles } from './git-no-follow-unlink';
import { daemonFolderCommitAddon } from './companion-paths';
import type { CanopyFramedConnection } from '@canopy/core-transport';
import { CANOPY_IN_PROCESS_WORKER_TARGET_ID } from '@canopy/protocol/canopy-core';
import {
  createCanopyDaemonWorkerGraph,
  daemonWorkerCaller,
} from './bundled-graph';
import { createClosureGate } from './closure-gate';
import { sealClosure } from './seal-closure';
import { installDaemonWorktreeRowSource } from './worktree-row-source';
import {
  createDaemonDirectoryInputs,
  type DaemonDirectoryInputsOptions,
} from './directory-inputs';
import {
  listenDaemonWorkerEndpoint,
  type DaemonWorkerEndpoint,
} from './worker-endpoint';
import type { DaemonWorkerHandoff } from './worker-handoff';

const CONNECT_TIMEOUT_MS = 30_000;

export interface StartCanopyDaemonWorkerOptions {
  readonly dataRoot: string;
  readonly handoff: DaemonWorkerHandoff;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly pipeSecurityModule?: string;
  readonly platformFor?: (platform: PlatformServices) => PlatformServices;
  readonly createGitHost?: DaemonDirectoryInputsOptions['createGitHost'];
}

export interface RunningCanopyDaemonWorker {
  readonly disconnected: Promise<void>;
  stop(reason: string): Promise<ShutdownReport>;
  seal(): Promise<boolean>;
  gitSelections(): GitReadSelections;
}

export async function startCanopyDaemonWorker(
  options: StartCanopyDaemonWorkerOptions,
): Promise<RunningCanopyDaemonWorker> {
  const { dataRoot, handoff } = options;
  const os = hostPlatformOperatingSystem();
  const decorate =
    options.platformFor ?? ((raw: PlatformServices): PlatformServices => raw);
  const gate = createClosureGate(
    decorate(
      hostPlatformServices(
        createPlatformEndpointServices(os, {
          ...(os === 'win32' && {
            namedPipeSecurity: loadWindowsPipeSecurity(
              options.pipeSecurityModule ?? '',
            ),
          }),
        }),
      ),
    ),
  );
  const { platform } = gate;
  const inputs = createDaemonDirectoryInputs({
    os,
    canonicalDataRoot: dataRoot,
    environment: options.environment,
    ...(options.createGitHost && { createGitHost: options.createGitHost }),
  });
  const seal = (): Promise<boolean> => sealClosure(gate, inputs);
  let served: LocalWorkerBindingServer | undefined;
  let disconnect = (): void => undefined;
  const disconnected = new Promise<void>((settle) => {
    disconnect = settle;
  });
  const resolveScope = await createFilesystemScopeResolver({
    canonicalDataRoot: dataRoot,
    authorityId: handoff.authorityId,
    targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
    coworkManagedDirName: handoff.coworkManagedDirName,
    paths: { join, resolve, isAbsolute, sep, basename },
    rootIdentity: readNativeRootIdentity,
  });
  const graph = createCanopyDaemonWorkerGraph({
    identity: {
      runtimeId: randomUUID(),
      hostId: 'local',
      authorityId: handoff.authorityId,
    },
    filesystem: {
      os,
      resolveScope,
      bots: daemonBotWatchHomes(dataRoot, handoff.authorityId),
      directoryInputs: inputs.directoryInputs,
      services: inputs.services,
    },
    git: withGitHomeCheckouts(
      createRecordedWorkerGitHosts({
        dataRoot,
        authorityId: handoff.authorityId,
        recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
        os,
        arch: process.arch,
        git: inputs.git,
        writes: inputs.writes,
        files: daemonGitRecordFiles({
          os,
          addonPath: daemonFolderCommitAddon(os),
        }),
      }),
      {
        dataRoot,
        resolveScope,
        coworkManagedDirName: handoff.coworkManagedDirName,
      },
    ),
  });
  const { executor } = graph;
  if (executor === null) throw new Error('Worker graph has no executor.');
  const timer = setTimeout(() => {
    if (served === undefined) disconnect();
  }, CONNECT_TIMEOUT_MS);
  const serve = (connection: CanopyFramedConnection): void => {
    if (served !== undefined) return connection.close();
    clearTimeout(timer);
    served = serveLocalWorkerBinding({
      dispatcher: graph.dispatcher,
      definitions: executor.definitions,
      receipts: executor.receipts,
      caller: daemonWorkerCaller(handoff.authorityId),
      connection,
    });
    served.signal.addEventListener('abort', () => disconnect(), {
      once: true,
    });
  };
  let endpoint: DaemonWorkerEndpoint;
  const uninstallRowSource = installDaemonWorktreeRowSource(dataRoot);
  try {
    await graph.start();
    endpoint = await listenDaemonWorkerEndpoint({
      endpoints: platform.endpoints,
      dataRoot,
      endpointName: handoff.endpointName,
      auth: { secret: handoff.secret, dataRootHash: handoff.dataRootHash },
      onConnection: serve,
    });
  } catch (error) {
    clearTimeout(timer);
    uninstallRowSource();
    await graph.shutdown('startup failed').catch(() => undefined);
    await seal();
    throw error;
  }
  const bound = endpoint;
  let stopping: Promise<ShutdownReport> | undefined;
  return {
    disconnected,
    stop: (reason) =>
      (stopping ??= (async (): Promise<ShutdownReport> => {
        clearTimeout(timer);
        served?.close();
        await bound.close().catch(() => undefined);
        try {
          return await graph.shutdown(reason);
        } finally {
          uninstallRowSource();
        }
      })()),
    seal,
    gitSelections: () => inputs.gitSelections(),
  };
}
