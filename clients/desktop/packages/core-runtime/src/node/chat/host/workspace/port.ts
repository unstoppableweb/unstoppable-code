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

export type CodeReviewNamespaceQualificationFailure = Error & {
  readonly code: 'code_review_namespace_unqualified';
  readonly reason: CodeReviewNamespaceQualificationReason;
  readonly detail: unknown;
};

export interface DeltaJournalCheckpointRotation {
  previousMtimeNs: string;
  mtimeNs: string;
}

export interface ChatWorktreeRow {
  uuid: string;
  storageKey?: string;
  createdAt: string;
}

export type WorktreeListAuthority = PersistedFileAuthority | 'partial';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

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

export interface WorkspacePort {
  toArchivedChatSummary: (
    entry: ArchivedChatEntry,
    now: number,
  ) => ArchivedChatSummary;
  readChatArchivesFileForIndex: (
    projectId: string,
    worktreeId: string,
  ) => Promise<ArchivedChatsFile>;
  resolveChatTabsFilePath: (projectId: string, worktreeId: string) => string;
  resolveChatArchivesFilePath: (
    projectId: string,
    worktreeId: string,
  ) => string;
  resolveChatJournalFilePath: (projectId: string, worktreeId: string) => string;
  getDataDir: () => string;
  getWorktreeDir: (projectId: string, worktreeId: string) => string;
  getWorktreeDataDir: (workspaceId: string, worktreeId: string) => string;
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

export function chatScopeWithoutWorktreeRows(
  projectId: string,
  worktreeId: string,
): 'cowork' | 'code_review' | null {
  const port = installedWorkspacePort();
  if (port.chatScopeWithoutWorktreeRows)
    return port.chatScopeWithoutWorktreeRows(projectId, worktreeId);
  return isCoworkWorkspace(projectId) ? 'cowork' : null;
}
