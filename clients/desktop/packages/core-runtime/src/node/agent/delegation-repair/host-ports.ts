import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type { PersistedFileAuthority } from '../../w5/file-store';
import {
  emptyChatInstallSlot,
  installIntoChatSlot,
  type ChatInstallSlot,
} from '../../chat/install-slot';
import type { WorkspaceIndexSnapshot } from '../../w5/workspace-index-repository';

/** A workspace manifest read: only its authority and type are used. */
export interface StartupStreamRepairManifestRead {
  readonly authority: string;
  readonly config: { readonly type: WorkspaceType };
}

/**
 * A worktree list read's authority, as the workspace host port types it:
 * restated here so the repair job does not reach that port (CAN-9199).
 */
export type StartupStreamRepairWorktreeListAuthority =
  | PersistedFileAuthority
  | 'partial';

/** A worktree list read: each worktree's id, incarnation and the list's authority. */
export interface StartupStreamRepairWorktreesRead {
  readonly worktrees: readonly {
    readonly uuid: string;
    readonly createdAt: string;
  }[];
  readonly authority: StartupStreamRepairWorktreeListAuthority;
}

/** A parsed Work Entry registry: each entry's id and incarnation. */
export interface StartupStreamRepairWorkEntriesFile {
  readonly entries: readonly {
    readonly id: string;
    readonly createdAt: string;
  }[];
}

/**
 * What the startup stream repair job reads and writes through its host:
 * the workspace index, manifests, worktree lists and Work Entry parsing,
 * the canonical directories, and the checkpoint file's path and atomic writer.
 * A host must also install the delegation store's ports
 * (`installDelegationHostPorts`): discovery counts records through
 * FileDelegationStorage, which refuses without them.
 */
export interface StartupStreamRepairHostPorts {
  readonly readWorkspaceIndex: () => Promise<WorkspaceIndexSnapshot>;
  readonly readWorkspaceConfigDetailed: (
    projectId: string,
  ) => Promise<StartupStreamRepairManifestRead>;
  readonly readWorkspaceWorktreesDetailed: (
    projectId: string,
    options: { persistRemovalCleanup: false },
  ) => Promise<StartupStreamRepairWorktreesRead>;
  readonly parseWorkEntriesFile: (
    raw: string,
  ) => StartupStreamRepairWorkEntriesFile;
  readonly getWorkspaceDir: (projectId: string) => string;
  readonly getAppManagedChatWorkspaceDir: (projectId: string) => string;
  readonly getAppWorkspacesRootDir: () => string;
  readonly checkpointPath: () => string;
  readonly writeFileAtomically: (
    filePath: string,
    data: string,
    options: { encoding: 'utf8'; mode: number; durable: true },
  ) => Promise<void>;
}

/** With no ports installed, every read and write refuses. */
export class StartupStreamRepairHostPortsUnavailableError extends Error {
  readonly code = 'startup_stream_repair_host_ports_unavailable';

  constructor() {
    super('No host ports are installed for startup stream repair');
    this.name = 'StartupStreamRepairHostPortsUnavailableError';
  }
}

export class StartupStreamRepairHostPortsConflictError extends Error {
  readonly code = 'startup_stream_repair_host_ports_conflict';

  constructor() {
    super(
      'Different host ports are already installed for startup stream repair',
    );
    this.name = 'StartupStreamRepairHostPortsConflictError';
  }
}

const portsSlot: ChatInstallSlot<StartupStreamRepairHostPorts> =
  emptyChatInstallSlot<StartupStreamRepairHostPorts>();

/**
 * Installs the host's ports once, as `installIntoChatSlot` does; the same
 * ports join the live installation. Returns the uninstall handle.
 */
export function installStartupStreamRepairHostPorts(
  ports: StartupStreamRepairHostPorts,
): () => void {
  return installIntoChatSlot(portsSlot, ports, {
    conflict: () => new StartupStreamRepairHostPortsConflictError(),
  });
}

export function startupStreamRepairHostPorts(): StartupStreamRepairHostPorts {
  const installed = portsSlot.installed;
  if (installed === undefined)
    throw new StartupStreamRepairHostPortsUnavailableError();
  return installed;
}
