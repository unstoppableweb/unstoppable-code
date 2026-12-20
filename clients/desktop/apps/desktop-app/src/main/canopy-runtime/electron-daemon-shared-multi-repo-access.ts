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

/*
 * The Create shared project dialog's preview (CAN-9912 L6). core-daemon
 * answers `core.workspace.sharedMultiRepo.prepare` from its own account
 * record, W5 records, workspace context, catalog and Git reader. Electron
 * main authenticates the window, then only asks on its own peer session;
 * it decides nothing in process. Create and the creation reads stay in main.
 */

const QUERY = 'core.workspace.sharedMultiRepo.prepare';

/** Where core-daemon answers the preview: every desktop platform. */
export const DAEMON_SHARED_MULTI_REPO_PREPARE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** The message the dialog shows when the daemon cannot answer. */
export const SHARED_MULTI_REPO_PREPARE_UNAVAILABLE =
  "The app's background service is unavailable. Try again in a moment.";

export interface SharedMultiRepoPrepareClient {
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

/** A local desktop window, or a paired portal session, as main resolved it. */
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

/** Main's own session: this app's proven peer, asking for the workspace read. */
async function session(): Promise<SharedMultiRepoPrepareClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:shared-multi-repo-prepare',
    authorityId,
    interfaceKind: 'desktop',
    // The org catalog read grant is the daemon's peer-only gate for prepare.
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

export interface SharedMultiRepoPrepareRoute {
  /** Main's session to core-daemon; its own peer session by default. */
  readonly client?: () => Promise<SharedMultiRepoPrepareClient>;
  /** Whether main has latched the daemon as unusable; the shared health by default. */
  readonly isLatched?: () => boolean;
  /** The host platform; the running one by default. */
  readonly platform?: () => PlatformOperatingSystem | null;
}

/**
 * core-daemon's preview. A daemon refusal keeps its message, so the dialog
 * shows what main showed. An unselected host, a latched, unreachable or
 * unadvertising daemon, or a lost session fails closed with
 * {@link SHARED_MULTI_REPO_PREPARE_UNAVAILABLE}.
 */
export async function prepareSharedMultiRepoInDaemon(
  params: PrepareSharedMultiRepoParams,
  route: SharedMultiRepoPrepareRoute = {},
): Promise<PreparedSharedMultiRepo> {
  const platform = (route.platform ?? hostPlatform)();
  if (
    platform === null ||
    !DAEMON_SHARED_MULTI_REPO_PREPARE_PLATFORMS[platform]
  )
    throw new Error(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw new Error(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
  let connected: SharedMultiRepoPrepareClient;
  try {
    connected = await (route.client ?? session)();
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
    // A typed refusal (selection, sign-in, membership, unreadable records)
    // carries the message main showed; an internal failure does not.
    if (error instanceof CanopyClientError && error.payload.kind !== 'internal')
      throw new Error(error.payload.message);
    throw new Error(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
  }
}
