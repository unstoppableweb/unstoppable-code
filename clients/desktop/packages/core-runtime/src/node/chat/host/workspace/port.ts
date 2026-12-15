import type {
  ArchivedChatEntry,
  ArchivedChatSummary,
  ArchivedChatsFile,
} from '@canopy/agent-transcript/chat-state/types';
import type { PersistedFileAuthority } from '../../../w5/file-store';
import type { W5WorktreeListRow } from '../../../w5/worktree-list-repository';
import type { WorkspaceWorktreeReadRow } from '../../../workspace/read-formats';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { installIntoChatSlot } from '../../install-slot';
import { workspacePortState } from './port-state';
import { isCoworkWorkspace } from '../../../workspace/workspace-registry';

export interface WorktreeTargetIds {
  projectId: string;
  worktreeId: string;
}

export type CodeReviewNamespaceEffect =
  | 'mutation'
  | 'cold_load'
  | 'promotion'
  | 'cleanup';

export type CodeReviewNamespaceQualificationReason =
  | 'unresolved'
  | 'routing_changed'
  | 'disk_full'
  | 'permission'
  | 'io';

/** A failed qualification as the host records it; reported, never thrown. */
export type CodeReviewNamespaceQualificationFailure = Error & {
  readonly code: 'code_review_namespace_unqualified';
  readonly reason: CodeReviewNamespaceQualificationReason;
  readonly detail: unknown;
};

/** A checkpoint replaced the journal file without changing committed state. */
export interface DeltaJournalCheckpointRotation {
  previousMtimeNs: string;
  mtimeNs: string;
}

/** The part of a workspace worktree row that chat code reads (CAN-9199 Q1). */
export interface ChatWorktreeRow {
  uuid: string;
  storageKey?: string;
  createdAt: string;
}

/** Authority of a worktree list read: `partial` when unreadable rows were omitted. */
export type WorktreeListAuthority = PersistedFileAuthority | 'partial';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

// Compile-time pin (CAN-9199 Q1): ChatWorktreeRow must stay identical to the
// picked fields of the W5 row types so implementations can pass rows through
// without copying.
export type ChatWorktreeRowMatchesW5Row = AssertTrue<
  Same<
    ChatWorktreeRow,
    Pick<W5WorktreeListRow, 'uuid' | 'storageKey' | 'createdAt'>
  >
>;
export type ChatWorktreeRowMatchesW5ReadRow = AssertTrue<
  Same<
    ChatWorktreeRow,
    Pick<WorkspaceWorktreeReadRow, 'uuid' | 'storageKey' | 'createdAt'>
  >
>;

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
  /** Must validate ids and return a path under the host's chat data root. */
  resolveChatTabsFilePath: (projectId: string, worktreeId: string) => string;
  /** Must validate ids and return a path under the host's chat data root. */
  resolveChatArchivesFilePath: (
    projectId: string,
    worktreeId: string,
  ) => string;
  /** Must validate ids and return a path under the host's chat data root. */
  resolveChatJournalFilePath: (projectId: string, worktreeId: string) => string;
  /**
   * Returns the host's canonical data root directory. Desktop may switch roots
   * under its code-review storage identity; the daemon returns its fixed
   * `dataRoot` and refuses code-review scopes fail-closed before chat storage.
   */
  getDataDir: () => string;
  /**
   * Must validate ids and return a checkout directory confined under the host's
   * data root. Hosts (such as core-daemon) may fail closed by throwing a typed
   * error for unserved scopes, invalid ids, symlink escapes, or unregistered
   * worktrees absent from the W5 registry (including pre-registration creation).
   */
  getWorktreeDir: (projectId: string, worktreeId: string) => string;
  /**
   * Must validate ids and return a worktree-data directory confined under the
   * host's data root. Hosts (such as core-daemon) may fail closed by throwing a
   * typed error for unserved scopes, invalid ids, symlink escapes, or
   * unregistered worktrees absent from the W5 registry (including
   * pre-registration creation).
   */
  getWorktreeDataDir: (workspaceId: string, worktreeId: string) => string;
  /**
   * Predicate reporting whether a worktree should be treated as removed rather
   * than confirmed live. Without `createdAt`, any incarnation counts. Once a
   * port is installed, this predicate does not throw: hosts (such as
   * core-daemon) fail closed by returning `true` for unserved scopes, invalid
   * ids, missing/unreadable registries, unregistered rows, or mismatched
   * `createdAt`, so callers fall through to the authoritative list read.
   */
  isWorkspaceWorktreeRecentlyRemoved: (
    workspaceId: string,
    worktreeId: string,
    createdAt?: string,
  ) => boolean;
  resolveRegisteredChatWorktree: (
    projectId: string,
    worktreeId: string,
  ) => WorktreeTargetIds;
  noteCodeReviewNamespaceEffect: (effect: CodeReviewNamespaceEffect) => void;
  ensureCodeReviewNamespaceQualification: (
    retry?: boolean,
  ) => Promise<CodeReviewNamespaceQualificationFailure | undefined>;
  refreshWorkEntrySummaryStamp: (
    projectId: string,
    entryId: string,
    rotation: DeltaJournalCheckpointRotation,
  ) => Promise<void>;
  readWorkspaceWorktreesDetailed: (
    workspaceId: string,
    options?: {
      persistRemovalCleanup?: false;
      includeRecentlyRemoved?: true;
    },
  ) => Promise<{
    worktrees: ChatWorktreeRow[];
    authority: WorktreeListAuthority;
  }>;
  /**
   * CAN-9909 8a-H SC-2, SC-5a: the kind of a chat scope that keeps no W5
   * worktree row yet may hold storage: `cowork` for a cowork workspace's
   * Work Entry, `code_review` for a review key with a live registry row
   * (neither retiring nor detached); otherwise null. A host that types
   * scopes outside chat answers it (core-daemon from the W5 manifest and the
   * review registry its chat gate reads); without it the shared workspace
   * registry answers cowork, which Electron main fills from its sidebar
   * reads.
   */
  chatScopeWithoutWorktreeRows?: (
    projectId: string,
    worktreeId: string,
  ) => 'cowork' | 'code_review' | null;
}

export const WORKSPACE_PORT_MEMBERS = [
  'toArchivedChatSummary',
  'readChatArchivesFileForIndex',
  'resolveChatTabsFilePath',
  'resolveChatArchivesFilePath',
  'resolveChatJournalFilePath',
  'getDataDir',
  'getWorktreeDir',
  'getWorktreeDataDir',
  'isWorkspaceWorktreeRecentlyRemoved',
  'resolveRegisteredChatWorktree',
  'noteCodeReviewNamespaceEffect',
  'ensureCodeReviewNamespaceQualification',
  'refreshWorkEntrySummaryStamp',
  'readWorkspaceWorktreesDetailed',
] as const satisfies readonly (keyof WorkspacePort)[];

/** The members a host may leave out; each has a shared default. */
export const WORKSPACE_PORT_OPTIONAL_MEMBERS = [
  'chatScopeWithoutWorktreeRows',
] as const satisfies readonly (keyof WorkspacePort)[];

export type WorkspacePortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<
    WorkspacePort,
    readonly [
      ...typeof WORKSPACE_PORT_MEMBERS,
      ...typeof WORKSPACE_PORT_OPTIONAL_MEMBERS,
    ]
  >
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

/** Installs the host's port once, as `installIntoChatSlot` does; returns its uninstall handle. */
export function installWorkspacePort(port: WorkspacePort): () => void {
  return installIntoChatSlot(workspacePortState, port, {
    conflict: () => new WorkspacePortConflictError(),
  });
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

export function resolveChatTabsFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return installedWorkspacePort().resolveChatTabsFilePath(
    projectId,
    worktreeId,
  );
}

export function resolveChatArchivesFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return installedWorkspacePort().resolveChatArchivesFilePath(
    projectId,
    worktreeId,
  );
}

export function resolveChatJournalFilePath(
  projectId: string,
  worktreeId: string,
): string {
  return installedWorkspacePort().resolveChatJournalFilePath(
    projectId,
    worktreeId,
  );
}

export function getDataDir(): string {
  return installedWorkspacePort().getDataDir();
}

export function getWorktreeDir(projectId: string, worktreeId: string): string {
  return installedWorkspacePort().getWorktreeDir(projectId, worktreeId);
}

export function getWorktreeDataDir(
  workspaceId: string,
  worktreeId: string,
): string {
  return installedWorkspacePort().getWorktreeDataDir(workspaceId, worktreeId);
}

export function isWorkspaceWorktreeRecentlyRemoved(
  ...args: Parameters<WorkspacePort['isWorkspaceWorktreeRecentlyRemoved']>
): ReturnType<WorkspacePort['isWorkspaceWorktreeRecentlyRemoved']> {
  return installedWorkspacePort().isWorkspaceWorktreeRecentlyRemoved(...args);
}

export function resolveRegisteredChatWorktree(
  projectId: string,
  worktreeId: string,
): WorktreeTargetIds {
  return installedWorkspacePort().resolveRegisteredChatWorktree(
    projectId,
    worktreeId,
  );
}

export function noteCodeReviewNamespaceEffect(
  effect: CodeReviewNamespaceEffect,
): void {
  installedWorkspacePort().noteCodeReviewNamespaceEffect(effect);
}

export async function ensureCodeReviewNamespaceQualification(
  ...args: Parameters<WorkspacePort['ensureCodeReviewNamespaceQualification']>
): ReturnType<WorkspacePort['ensureCodeReviewNamespaceQualification']> {
  return installedWorkspacePort().ensureCodeReviewNamespaceQualification(
    ...args,
  );
}

export async function refreshWorkEntrySummaryStamp(
  projectId: string,
  entryId: string,
  rotation: DeltaJournalCheckpointRotation,
): Promise<void> {
  return installedWorkspacePort().refreshWorkEntrySummaryStamp(
    projectId,
    entryId,
    rotation,
  );
}

export async function readWorkspaceWorktreesDetailed(
  ...args: Parameters<WorkspacePort['readWorkspaceWorktreesDetailed']>
): ReturnType<WorkspacePort['readWorkspaceWorktreesDetailed']> {
  return installedWorkspacePort().readWorkspaceWorktreesDetailed(...args);
}

/**
 * The kind of a chat scope that keeps no W5 worktree row (the installed
 * port's answer, else cowork from the shared workspace registry).
 */
export function chatScopeWithoutWorktreeRows(
  projectId: string,
  worktreeId: string,
): 'cowork' | 'code_review' | null {
  const port = installedWorkspacePort();
  if (port.chatScopeWithoutWorktreeRows)
    return port.chatScopeWithoutWorktreeRows(projectId, worktreeId);
  return isCoworkWorkspace(projectId) ? 'cowork' : null;
}
