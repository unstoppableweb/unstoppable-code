import type { SessionViewModel } from '@canopy/app-core';
import { chatTabLabel } from '@canopy/protocol';
import type { SidebarActivitySection } from '@canopy/protocol/sidebar';

export type { SidebarActivitySection };

export type SidebarActivityChatStatus =
  | 'question'
  | 'approval'
  | 'plan'
  | 'failed'
  | 'working'
  | 'idle';

interface ChatActivity {
  readonly pendingQuestions?: readonly { readonly answered: boolean }[];
  readonly awaitingApproval?: boolean;
  readonly planReview?: object | null;
  readonly planExitPending?: boolean;
  readonly lastTurnEnd?: { readonly outcome: string };
  readonly turnActive?: boolean;
  readonly hasActiveChat?: boolean;
  readonly backgroundTasks?: number;
}

export function sidebarActivityChatStatus(
  chat: ChatActivity,
): SidebarActivityChatStatus {
  if (chat.pendingQuestions?.some((question) => !question.answered))
    return 'question';
  if (chat.awaitingApproval) return 'approval';
  if (chat.planExitPending || chat.planReview) return 'plan';
  if (chat.turnActive || chat.hasActiveChat || (chat.backgroundTasks ?? 0) > 0)
    return 'working';
  return chat.lastTurnEnd?.outcome === 'failed' ? 'failed' : 'idle';
}

type ShellWorkspace = SessionViewModel['workspaces'][number];

export interface SidebarActivityWorkspace {
  readonly localId: string;
  readonly name: string;
  readonly type?: ShellWorkspace['type'];
  readonly hidden?: boolean;
  readonly placeholder?: unknown;
  readonly repos?: readonly { readonly id: string; readonly name: string }[];
}

export interface SidebarActivityWorktree {
  readonly localId: string;
  readonly workspaceLocalId: string;
  readonly branch: string;
  readonly label?: string;
  readonly hidden?: boolean;
}

interface SidebarActivityChatFields extends ChatActivity {
  readonly title: string;
  readonly customTitle?: string;
  readonly description?: string;
  readonly createdAt?: string;
  readonly lastMessageAt?: string;
}

export interface SidebarActivityStandaloneChat extends SidebarActivityChatFields {
  readonly localId: string;
  readonly projectLocalId?: string;
  readonly archived?: boolean;
  readonly hasUnread?: boolean;
  readonly workEntryId?: string;
}

export interface SidebarActivityChatSummary extends SidebarActivityChatFields {
  readonly hasUnread?: boolean;
  readonly archived?: boolean;
  readonly chatId: string;
  readonly scope: string;
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly selectedRepoId?: string;
}

export interface SidebarActivityInventory {
  readonly workspaces: readonly SidebarActivityWorkspace[];
  readonly worktrees: readonly SidebarActivityWorktree[];
  readonly standaloneChats: readonly SidebarActivityStandaloneChat[];
  readonly chatSummaries: readonly SidebarActivityChatSummary[];
}

export type SidebarActivitySpaceMuted = (
  workspaceLocalId: string,
  spaceLocalId: string,
) => boolean;

export interface SidebarActivityBuildInput {
  readonly inventory: SidebarActivityInventory;
  readonly unreadKeys?: ReadonlySet<string>;
  readonly worktreeLabel?: (
    workspace: SidebarActivityWorkspace,
    worktree: SidebarActivityWorktree,
  ) => string;
}

interface SidebarActivityEntryBase {
  readonly key: string;
  readonly chatId: string;
  readonly status: SidebarActivityChatStatus;
  readonly unread: boolean;
  readonly title: string;
  readonly workspaceName: string;
  readonly recencyAt: number | null;
}

export interface SidebarActivityWorktreeEntry extends SidebarActivityEntryBase {
  readonly kind: 'worktree-chat';
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly branchLabel: string;
  readonly onlyChat: boolean;
  readonly repositoryName: string;
}

export interface SidebarActivityStandaloneEntry extends SidebarActivityEntryBase {
  readonly kind: 'standalone-chat';
  readonly projectLocalId: string;
  readonly workEntryId?: string;
}

export type SidebarActivityEntry =
  | SidebarActivityWorktreeEntry
  | SidebarActivityStandaloneEntry;

export type SidebarActivitySnapshot = readonly SidebarActivityEntry[];

export function groupSidebarActivity(
  entries: SidebarActivitySnapshot,
  live?: {
    readonly status: (entry: SidebarActivityEntry) => SidebarActivityChatStatus;
    readonly unread: (entry: SidebarActivityEntry) => boolean;
  },
): Record<SidebarActivitySection, SidebarActivityEntry[]> {
  const groups: Record<SidebarActivitySection, SidebarActivityEntry[]> = {
    attention: [],
    unread: [],
    working: [],
    idle: [],
  };
  for (const entry of entries) {
    const status = live?.status(entry) ?? entry.status;
    const unread = live?.unread(entry) ?? entry.unread;
    const row =
      status === entry.status && unread === entry.unread
        ? entry
        : { ...entry, status, unread };
    if (status !== 'idle' && status !== 'working') groups.attention.push(row);
    else if (unread) groups.unread.push(row);
    else groups[status].push(row);
  }
  return groups;
}

export function sidebarActivityWorktreeChatKey(
  workspaceLocalId: string,
  worktreeLocalId: string,
  chatId: string,
): string {
  return JSON.stringify([
    'worktree',
    workspaceLocalId,
    worktreeLocalId,
    chatId,
  ]);
}

export function sidebarActivityStandaloneChatKey(
  projectLocalId: string,
  chatId: string,
): string {
  return JSON.stringify(['standalone', projectLocalId, chatId]);
}

function isId(value: string | undefined): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(value);
}

function parseTime(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function recencyOf(
  lastMessageAt: string | undefined,
  createdAt: string | undefined,
): number | null {
  return parseTime(lastMessageAt) ?? parseTime(createdAt);
}

export function compareSidebarActivityEntries(
  first: SidebarActivityEntry,
  second: SidebarActivityEntry,
): number {
  if (first.recencyAt !== second.recencyAt) {
    if (first.recencyAt === null) return 1;
    if (second.recencyAt === null) return -1;
    return second.recencyAt - first.recencyAt;
  }
  return first.key < second.key ? -1 : first.key > second.key ? 1 : 0;
}

function mergeDuplicate(
  kept: SidebarActivityEntry,
  next: SidebarActivityEntry,
): SidebarActivityEntry {
  const newer = compareSidebarActivityEntries(kept, next) <= 0 ? kept : next;
  return { ...newer, unread: kept.unread || next.unread };
}

function worktreeEntries(
  input: SidebarActivityBuildInput,
  visibleWorkspaces: ReadonlyMap<string, SidebarActivityWorkspace>,
): SidebarActivityEntry[] {
  const { inventory } = input;
  const worktrees = new Map<string, SidebarActivityWorktree>();
  for (const worktree of inventory.worktrees) {
    if (worktree.hidden === true) continue;
    worktrees.set(
      JSON.stringify([worktree.workspaceLocalId, worktree.localId]),
      worktree,
    );
  }
  const entries: SidebarActivityEntry[] = [];
  for (const summary of inventory.chatSummaries) {
    if (summary.scope !== 'worktree' || summary.archived === true) continue;
    const { workspaceLocalId, worktreeLocalId, chatId } = summary;
    if (!isId(workspaceLocalId) || !isId(worktreeLocalId) || !isId(chatId))
      continue;
    const workspace = visibleWorkspaces.get(workspaceLocalId);
    if (
      workspace === undefined ||
      (workspace.type !== 'single-repo' && workspace.type !== 'multi-repo')
    )
      continue;
    const worktree = worktrees.get(
      JSON.stringify([workspaceLocalId, worktreeLocalId]),
    );
    if (worktree === undefined) continue;
    const key = sidebarActivityWorktreeChatKey(
      workspaceLocalId,
      worktreeLocalId,
      chatId,
    );
    const repositoryName =
      workspace.repos?.find((repo) => repo.id === summary.selectedRepoId)
        ?.name ?? workspace.name;
    entries.push({
      kind: 'worktree-chat',
      onlyChat: false,
      key,
      chatId,
      status: sidebarActivityChatStatus(summary),
      unread: input.unreadKeys?.has(key) ?? summary.hasUnread === true,
      title: chatTabLabel(summary),
      workspaceName: workspace.name,
      recencyAt: recencyOf(summary.lastMessageAt, summary.createdAt),
      workspaceLocalId,
      worktreeLocalId,
      branchLabel:
        input.worktreeLabel?.(workspace, worktree) ?? worktree.branch,
      repositoryName,
    });
  }
  return entries;
}

function standaloneEntries(
  input: SidebarActivityBuildInput,
  visibleWorkspaces: ReadonlyMap<string, SidebarActivityWorkspace>,
): SidebarActivityEntry[] {
  const entries: SidebarActivityEntry[] = [];
  for (const chat of input.inventory.standaloneChats) {
    if (chat.archived === true) continue;
    if (!isId(chat.localId) || !isId(chat.projectLocalId)) continue;
    const workspace = visibleWorkspaces.get(chat.projectLocalId);
    if (workspace?.type !== 'cowork') continue;
    const key = sidebarActivityStandaloneChatKey(
      chat.projectLocalId,
      chat.localId,
    );
    entries.push({
      kind: 'standalone-chat',
      key,
      chatId: chat.localId,
      status: sidebarActivityChatStatus(chat),
      unread: input.unreadKeys?.has(key) ?? chat.hasUnread === true,
      title: chatTabLabel(chat),
      workspaceName: workspace.name,
      recencyAt: recencyOf(chat.lastMessageAt, chat.createdAt),
      projectLocalId: chat.projectLocalId,
      ...(chat.workEntryId !== undefined
        ? { workEntryId: chat.workEntryId }
        : {}),
    });
  }
  return entries;
}

export function buildSidebarActivitySnapshot(
  input: SidebarActivityBuildInput,
): SidebarActivitySnapshot {
  const visibleWorkspaces = new Map<string, SidebarActivityWorkspace>();
  for (const workspace of input.inventory.workspaces) {
    if (workspace.hidden === true || workspace.placeholder !== undefined)
      continue;
    if (!isId(workspace.localId)) continue;
    visibleWorkspaces.set(workspace.localId, workspace);
  }
  const byKey = new Map<string, SidebarActivityEntry>();
  for (const entry of [
    ...worktreeEntries(input, visibleWorkspaces),
    ...standaloneEntries(input, visibleWorkspaces),
  ]) {
    const kept = byKey.get(entry.key);
    byKey.set(entry.key, kept ? mergeDuplicate(kept, entry) : entry);
  }
  const counts = new Map<string, number>();
  for (const entry of byKey.values()) {
    if (entry.kind !== 'worktree-chat') continue;
    const scope = `${entry.workspaceLocalId}/${entry.worktreeLocalId}`;
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }
  const rows = Array.from(byKey.values(), (entry) => {
    if (
      entry.kind === 'worktree-chat' &&
      counts.get(`${entry.workspaceLocalId}/${entry.worktreeLocalId}`) === 1
    )
      return Object.freeze({ ...entry, onlyChat: true });
    return Object.freeze(entry);
  });
  return Object.freeze(rows.sort(compareSidebarActivityEntries));
}
