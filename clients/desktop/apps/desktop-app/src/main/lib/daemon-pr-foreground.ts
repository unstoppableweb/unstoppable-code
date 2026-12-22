import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_PULL_REQUEST_POLLER_GRANTS,
  type CanopyCallerDescriptor,
  type CorePullRequestPollerForegroundSetResultSchema,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_PR_FOREGROUND_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export type PrForeground = NonNullable<
  z.output<typeof CorePullRequestPollerForegroundSetResultSchema>['foreground']
>;
const owner = new AbortController();

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.pullRequest.poller.unavailable',
    message: 'The background service cannot select the foreground worktree.',
    retry: { kind: 'same_request' },
  });
}

export async function selectPrForegroundInDaemon(
  projectId: string | null,
  worktreeId: string | null,
): Promise<PrForeground | undefined> {
  if (
    !DAEMON_PR_FOREGROUND_PLATFORMS[hostPlatformOperatingSystem()] ||
    getElectronDaemonHealth().isLatched()
  )
    throw unavailable();
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
    throw unavailable();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pr-foreground',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_PULL_REQUEST_POLLER_GRANTS.host],
  };
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  if (
    !client.manifest.has('operations', 'core.pullRequest.poller.foreground.set')
  )
    throw unavailable();
  const { tracked, foreground } = await client.instruction(
    'core.pullRequest.poller.foreground.set',
    { projectId, worktreeId },
    { signal: AbortSignal.timeout(5_000) },
  );
  if (!tracked) return undefined;
  if (
    !foreground ||
    foreground.projectId !== projectId ||
    foreground.worktreeId !== worktreeId
  )
    throw unavailable();
  return foreground;
}
