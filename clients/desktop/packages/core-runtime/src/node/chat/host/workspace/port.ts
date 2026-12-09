import type {
  ArchivedChatEntry,
  ArchivedChatSummary,
  ArchivedChatsFile,
} from '@canopy/agent-transcript/chat-state/types';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { workspacePortState } from './port-state';

/** The workspace, paths and archives reads that chat code reaches through its host. */
export interface WorkspacePort {
  toArchivedChatSummary: (
    entry: ArchivedChatEntry,
    now: number,
  ) => ArchivedChatSummary;
  readChatArchivesFileForIndex: (
    projectId: string,
    worktreeId: string,
  ) => Promise<ArchivedChatsFile>;
}

export const WORKSPACE_PORT_MEMBERS = [
  'toArchivedChatSummary',
  'readChatArchivesFileForIndex',
] as const satisfies readonly (keyof WorkspacePort)[];

export type WorkspacePortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<WorkspacePort, typeof WORKSPACE_PORT_MEMBERS>
>;

/**
 * Chat code reads workspace state only through the port its host installed.
 * With none installed every read refuses, so no caller gets a default.
 */
export class WorkspacePortUnavailableError extends Error {
  readonly code = 'chat_host_workspace_port_unavailable';

  constructor() {
    super('No workspace port is installed for chat');
    this.name = 'WorkspacePortUnavailableError';
  }
}

export class WorkspacePortConflictError extends Error {
  readonly code = 'chat_host_workspace_port_conflict';

  constructor() {
    super('A different workspace port is already installed for chat');
    this.name = 'WorkspacePortConflictError';
  }
}

/** Installs the host's port once; installing the same port again is a no-op. */
export function installWorkspacePort(port: WorkspacePort): void {
  const installed = workspacePortState.installed;
  if (installed === undefined) {
    workspacePortState.installed = port;
    return;
  }
  if (installed !== port) throw new WorkspacePortConflictError();
}

function installedWorkspacePort(): WorkspacePort {
  const port = workspacePortState.installed;
  if (port === undefined) throw new WorkspacePortUnavailableError();
  return port;
}

export function toArchivedChatSummary(
  entry: ArchivedChatEntry,
  now: number,
): ArchivedChatSummary {
  return installedWorkspacePort().toArchivedChatSummary(entry, now);
}

export async function readChatArchivesFileForIndex(
  projectId: string,
  worktreeId: string,
): Promise<ArchivedChatsFile> {
  return installedWorkspacePort().readChatArchivesFileForIndex(
    projectId,
    worktreeId,
  );
}
