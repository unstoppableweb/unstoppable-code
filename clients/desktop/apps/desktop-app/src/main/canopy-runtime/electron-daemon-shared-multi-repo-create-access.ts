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

const INSTRUCTION = 'core.workspace.sharedMultiRepo.create' as const;

export const DAEMON_SHARED_MULTI_REPO_CREATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export const SHARED_MULTI_REPO_CREATE_UNAVAILABLE =
  "The app's background service is unavailable. Try again in a moment.";

interface SharedMultiRepoCreateClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

interface SharedMultiRepoCreateSession {
  readonly client: SharedMultiRepoCreateClient;
  readonly signal: AbortSignal;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function selectDaemonSharedMultiRepoCreate(): boolean {
  const platform = hostPlatform();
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
    : | {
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

export async function createSharedMultiRepoInDaemon(
  caller: CanopyCallerDescriptor,
  command: SharedMultiRepoCreateCommand,
): Promise<SharedMultiRepoCreationStatus> {
  requireSharedMultiRepoCaller(caller);
  if (
    !selectDaemonSharedMultiRepoCreate() ||
    getElectronDaemonHealth().isLatched()
  ) {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  let connected: SharedMultiRepoCreateSession;
  try {
    connected = await openSession();
  } catch {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  if (connected.signal.aborted) {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  if (!connected.client.manifest.has('operations', INSTRUCTION)) {
    throw new Error(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
  }
  try {
    return await connected.client.instruction(
      INSTRUCTION,
      cloneCreateCommand(command),
      { signal: connected.signal },
    );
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
