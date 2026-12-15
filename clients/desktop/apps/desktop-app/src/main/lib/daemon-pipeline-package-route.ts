import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  PIPELINE_PACKAGE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelinePackageDismissalListResult,
  type PipelinePackageDismissalScope,
  type PipelinePackageDismissalSetParams,
  type PipelinePackageDismissalSetResult,
  type PipelinePackageInstallRecord,
  type PipelinePackageReadinessGetResult,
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
 * Electron main's pipeline package operations on the daemon (CAN-9910 S6):
 * - `core.pipeline.package.installs.list`
 * - `core.pipeline.package.readiness.get`
 * - `core.pipeline.package.dismissal.list`
 * - `core.pipeline.package.dismissal.set`
 *
 * Core-daemon is the sole writer of `pipeline-package-dismissals.json`; main
 * never falls back to a local dismissal writer.
 */

export const DAEMON_PIPELINE_PACKAGE_PLATFORMS: Readonly<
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

export function selectDaemonPipelinePackages(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_PIPELINE_PACKAGE_PLATFORMS[platform] === true
  );
}

const owner = new AbortController();

async function onSession<T>(
  run: (session: ElectronDaemonClient) => Promise<T>,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): Promise<T> {
  if (!selectDaemonPipelinePackages()) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Pipeline package daemon route is not selected on this host.',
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
    clientInstanceId: 'electron-main:pipeline-packages',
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
      message: 'The background service is unavailable for pipeline packages.',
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
        message:
          'Pipeline package operations are unavailable to this desktop session.',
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

export async function listPipelinePackageInstallsInDaemon(): Promise<
  PipelinePackageInstallRecord[]
> {
  try {
    const result = await onSession(
      (session) => session.query('core.pipeline.package.installs.list', {}),
      [PIPELINE_PACKAGE_GRANTS.read],
    );
    return result.installs;
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function getPipelinePackageReadinessInDaemon(
  pipelineId: string,
): Promise<PipelinePackageReadinessGetResult> {
  try {
    return await onSession(
      (session) =>
        session.query('core.pipeline.package.readiness.get', { pipelineId }),
      [PIPELINE_PACKAGE_GRANTS.read],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function listPipelinePackageDismissalsInDaemon(
  scope: PipelinePackageDismissalScope,
): Promise<PipelinePackageDismissalListResult> {
  try {
    return await onSession(
      (session) =>
        session.query('core.pipeline.package.dismissal.list', { scope }),
      [PIPELINE_PACKAGE_GRANTS.read],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function setPipelinePackageDismissalsInDaemon(
  scope: PipelinePackageDismissalScope,
  dismissals: PipelinePackageDismissalSetParams['dismissals'],
  idempotencyKey = randomUUID(),
): Promise<PipelinePackageDismissalSetResult> {
  try {
    return await onSession(
      (session) =>
        session.instruction(
          'core.pipeline.package.dismissal.set',
          {
            scope,
            dismissals: Array.from(
              new Map(
                dismissals.map((dismissal) => [
                  `${dismissal.provider}\0${dismissal.token}`,
                  dismissal,
                ]),
              ).values(),
            ),
          },
          { metadata: { idempotencyKey } },
        ),
      [PIPELINE_PACKAGE_GRANTS.read, PIPELINE_PACKAGE_GRANTS.write],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}
