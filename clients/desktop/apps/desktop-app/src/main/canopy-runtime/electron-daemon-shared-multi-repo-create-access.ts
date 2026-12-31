import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_ORG_PROJECT_CATALOG_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  SharedMultiRepoCreateCommand,
  SharedMultiRepoCreationStatus,
} from '@canopy/protocol/org-projects';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { requireSharedMultiRepoCaller } from './electron-daemon-shared-multi-repo-access';

/*
 * CAN-9912 L6: desktop daemon-access client for
 * `core.workspace.sharedMultiRepo.create`. Electron main validates the window
 * caller first, then dispatches on its own lease-bound peer session. A typed
 * daemon refusal preserves its user-facing message; an unselected host,
 * latched/unreachable/unadvertising daemon, lapsed lease, or internal failure
 * fails closed with `SHARED_MULTI_REPO_CREATE_UNAVAILABLE`.
 */

const INSTRUCTION = 'core.workspace.sharedMultiRepo.create' as const;

/** Where core-daemon serves shared multi-repo creation: every desktop platform. */
export const DAEMON_SHARED_MULTI_REPO_CREATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** Message returned when the daemon cannot serve shared multi-repo creation. */
export const SHARED_MULTI_REPO_CREATE_UNAVAILABLE =
  "The app's background service is unavailable. Try again in a moment.";

export interface SharedMultiRepoCreateClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface SharedMultiRepoCreateSession {
  readonly client: SharedMultiRepoCreateClient;
  readonly signal?: AbortSignal;
}

export interface SharedMultiRepoCreateRoute {
  /** Main's lease-bound session to core-daemon; its own peer session by default. */
  readonly session?: () => Promise<SharedMultiRepoCreateSession>;
  /** Whether main has latched the daemon as unusable; the shared health by default. */
  readonly isLatched?: () => boolean;
  /** The host platform; the running one by default. */
  readonly platform?: () => PlatformOperatingSystem | null;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Whether `core.workspace.sharedMultiRepo.create` is enabled for `platform`. */
export function selectDaemonSharedMultiRepoCreate(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null && DAEMON_SHARED_MULTI_REPO_CREATE_PLATFORMS[platform]
  );
}

const owner = new AbortController();

async function openSession(): Promise<SharedMultiRepoCreateSession> {
  const { authorityId, canonicalDataRoot } =
    await getElectronDaemonFilesContext();
  const { isSameDataRoot, getDataDir } = await import('../lib/paths');
  if (!(await isSameDataRoot(canonicalDataRoot, getDataDir())))
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  const { ensureMultiRepoOwner } =
    await import('./core-shared-multi-repo-host');
  await ensureMultiRepoOwner();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:shared-multi-repo-create',
    authorityId,
    interfaceKind: 'desktop',
    // Peer-only org catalog write grant is the daemon handler's proven-peer gate.
    grants: ['core.workspace.write', CORE_ORG_PROJECT_CATALOG_GRANTS.write],
  };
  const opened = await getElectronDaemonConnections().get(caller, owner.signal);
  return {
    client: opened.client,
    signal: opened.signal,
  };
}

export async function resumeSharedMultiRepoInDaemon(): Promise<void> {
  if (
    !selectDaemonSharedMultiRepoCreate() ||
    getElectronDaemonHealth().isLatched()
  )
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  const { client, signal } = await openSession();
  await client.instruction(
    'core.workspace.sharedMultiRepo.resumePending',
    {},
    { signal },
  );
}

type SharedMultiRepoCreateWirePayload =
  Parameters<ElectronDaemonClient['instruction']> extends never
    ? never
    :
        | {
            mode: 'combine' | 'convert' | 'add-repositories';
            selections: { kind: 'workspace' | 'project'; id: string }[];
            request: {
              organizationId: string;
              creationKey: string;
              name: string;
              privateMemory?: boolean;
              sourceProjects: { projectId: string; expectedRevision: number }[];
            };
          }
        | { creationKey: string };

function cloneCreateCommand(
  command: SharedMultiRepoCreateCommand,
): SharedMultiRepoCreateWirePayload {
  if (!('request' in command)) {
    return { creationKey: command.creationKey };
  }
  return {
    mode: command.mode,
    selections: command.selections.map((selection) => ({ ...selection })),
    request: {
      organizationId: command.request.organizationId,
      creationKey: command.request.creationKey,
      name: command.request.name,
      ...(command.request.privateMemory !== undefined
        ? { privateMemory: command.request.privateMemory }
        : {}),
      sourceProjects: command.request.sourceProjects.map((source) => ({
        ...source,
      })),
    },
  };
}

/**
 * Dispatches `core.workspace.sharedMultiRepo.create` to `core-daemon` on
 * main's lease-bound peer session after enforcing the window/paired-portal
 * caller check. Fails closed with {@link SHARED_MULTI_REPO_CREATE_UNAVAILABLE}
 * when the daemon is unselected, latched, unreachable, unadvertising, lease-
 * lapsed, or hits an internal failure; preserves typed refusal messages.
 */
export async function createSharedMultiRepoInDaemon(
  caller: CanopyCallerDescriptor,
  command: SharedMultiRepoCreateCommand,
  route: SharedMultiRepoCreateRoute = {},
): Promise<SharedMultiRepoCreationStatus> {
  requireSharedMultiRepoCaller(caller);
  const platform = (route.platform ?? hostPlatform)();
  if (!selectDaemonSharedMultiRepoCreate(platform)) {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  let connected: SharedMultiRepoCreateSession;
  try {
    connected = await (route.session ?? openSession)();
  } catch {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  if (connected.signal?.aborted) {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  if (!connected.client.manifest.has('operations', INSTRUCTION)) {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  try {
    const payload = cloneCreateCommand(command);
    return await (connected.signal
      ? connected.client.instruction(INSTRUCTION, payload, {
          signal: connected.signal,
        })
      : connected.client.instruction(INSTRUCTION, payload));
  } catch (error) {
    if (
      error instanceof CanopyClientError &&
      error.payload.kind !== 'internal'
    ) {
      throw new Error(error.payload.message);
    }
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
}
