import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_ORG_PROJECT_CATALOG_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  PreparedSharedMultiRepo,
  PrepareSharedMultiRepoParams,
} from '@canopy/protocol/org-projects';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';

const QUERY = 'core.workspace.sharedMultiRepo.prepare';

export const DAEMON_SHARED_MULTI_REPO_PREPARE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const SHARED_MULTI_REPO_PREPARE_UNAVAILABLE =
  "The app's background service is unavailable. Try again in a moment.";

interface SharedMultiRepoPrepareClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export function requireSharedMultiRepoCaller(
  caller: CanopyCallerDescriptor,
): void {
  if (
    caller.authorityId !== 'local-desktop' ||
    caller.principalId !== 'local-desktop-user' ||
    (caller.interfaceKind !== 'desktop' && caller.interfaceKind !== 'portal')
  )
    throw new Error('A local or paired desktop session is required');
  if (
    caller.interfaceKind === 'portal' &&
    !caller.clientInstanceId.startsWith('portal-session:')
  )
    throw new Error('A paired session is required');
}

const owner = new AbortController();

async function session(): Promise<SharedMultiRepoPrepareClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:shared-multi-repo-prepare',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.workspace.read', CORE_ORG_PROJECT_CATALOG_GRANTS.read],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export async function prepareSharedMultiRepoInDaemon(
  params: PrepareSharedMultiRepoParams,
): Promise<PreparedSharedMultiRepo> {
  const platform = hostPlatform();
  if (
    platform === null ||
    !DAEMON_SHARED_MULTI_REPO_PREPARE_PLATFORMS[platform]
  )
    throw new Error(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
  if (getElectronDaemonHealth().isLatched())
    throw new Error(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
  let connected: SharedMultiRepoPrepareClient;
  try {
    connected = await session();
  } catch {
    throw new Error(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
  }
  if (!connected.manifest.has('operations', QUERY))
    throw new Error(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
  try {
    return await connected.query(QUERY, {
      mode: params.mode,
      selections: params.selections.map((selection) => ({ ...selection })),
    });
  } catch (error) {
    if (error instanceof CanopyClientError && error.payload.kind !== 'internal')
      throw new Error(error.payload.message);
    throw new Error(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
  }
}
