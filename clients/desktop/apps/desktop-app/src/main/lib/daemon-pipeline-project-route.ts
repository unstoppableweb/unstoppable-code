import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  PIPELINE_PROJECT_GRANTS,
  type CanopyCallerDescriptor,
  type PipelineProjectDiscoverParams,
  type PipelineProjectDiscoverResult,
  type PipelineProjectShareRemote,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/*
 * Electron main's project workflow operations on the daemon (CAN-9910 S1):
 * - `core.pipeline.project.discover`
 * - `core.pipeline.project.shareLink.get`
 * - `core.pipeline.project.shareLink.set`
 * - `core.pipeline.project.shareLink.clearByRemoteId`
 *
 * Core-daemon is the only writer of `<data>/pipelines/.project-share-links.json`
 * on every platform. Main keeps no local writer and no fallback: without the
 * daemon, discovery and every link read or write fail closed.
 */

export const DAEMON_PIPELINE_PROJECT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPipelineProjects(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_PIPELINE_PROJECT_PLATFORMS[platform] === true
  );
}

const owner = new AbortController();

async function onSession<T>(
  run: (session: ElectronDaemonClient) => Promise<T>,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): Promise<T> {
  if (!selectDaemonPipelineProjects()) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Project workflow daemon route is not selected on this host.',
      retry: { kind: 'never' },
    });
  }
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pipeline-projects',
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await run(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function rethrowDaemonError(error: unknown): never {
  const reason = daemonUnreachableReason(error);
  if (reason !== null) {
    // A lost connection is already tracked by the lease's restart attempt.
    if (reason !== 'connection_lost') {
      getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
    }
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'The background service is unavailable for project workflows.',
      retry: { kind: 'same_request', delayMs: 250 },
    });
  }
  if (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'permission_denied'
  ) {
    // An attached desktop may lack the spawning desktop's proven-peer grants.
    // Keep the refusal closed and expose an unavailable host capability.
    throw new CanopyOperationError(
      {
        kind: 'capability_unavailable',
        message: 'Project workflows are unavailable to this desktop session.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof CanopyClientError) {
    throw new CanopyOperationError(error.payload, error);
  }
  throw error;
}

/** Discovery with the daemon's share-link reconcile. */
export async function discoverProjectPipelinesInDaemon(
  params: PipelineProjectDiscoverParams,
): Promise<PipelineProjectDiscoverResult> {
  try {
    return await onSession(
      (session) =>
        session.instruction('core.pipeline.project.discover', params),
      [PIPELINE_PROJECT_GRANTS.write],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function getProjectPipelineShareLinkInDaemon(
  filePath: string,
  projectRootPath: string,
): Promise<PipelineProjectShareRemote | undefined> {
  try {
    const { remote } = await onSession(
      (session) =>
        session.query('core.pipeline.project.shareLink.get', {
          filePath,
          projectRootPath,
        }),
      [PIPELINE_PROJECT_GRANTS.read],
    );
    return remote ?? undefined;
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function setProjectPipelineShareLinkInDaemon(
  filePath: string,
  remote: PipelineProjectShareRemote,
): Promise<void> {
  try {
    await onSession(
      (session) =>
        session.instruction('core.pipeline.project.shareLink.set', {
          filePath,
          remote,
        }),
      [PIPELINE_PROJECT_GRANTS.write],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function clearProjectPipelineShareLinksInDaemon(
  remoteId: string,
): Promise<number> {
  try {
    const { cleared } = await onSession(
      (session) =>
        session.instruction('core.pipeline.project.shareLink.clearByRemoteId', {
          remoteId,
        }),
      [PIPELINE_PROJECT_GRANTS.write],
    );
    return cleared;
  } catch (error) {
    rethrowDaemonError(error);
  }
}
