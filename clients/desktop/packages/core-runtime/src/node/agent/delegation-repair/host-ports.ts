import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type { PersistedFileAuthority } from '../../w5/file-store';
import {
  emptyChatInstallSlot,
  installIntoChatSlot,
  type ChatInstallSlot,
} from '../../chat/install-slot';
import type { WorkspaceIndexSnapshot } from '../../w5/workspace-index-repository';

export interface StartupStreamRepairManifestRead {
  readonly authority: string;
  readonly config: { readonly type: WorkspaceType };
}

export type StartupStreamRepairWorktreeListAuthority =
  | PersistedFileAuthority
  | 'partial';

export interface StartupStreamRepairWorktreesRead {
  readonly worktrees: readonly {
    readonly uuid: string;
    readonly createdAt: string;
  }[];
  readonly authority: StartupStreamRepairWorktreeListAuthority;
}

export interface StartupStreamRepairWorkEntriesFile {
  readonly entries: readonly {
    readonly id: string;
    readonly createdAt: string;
  }[];
}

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
