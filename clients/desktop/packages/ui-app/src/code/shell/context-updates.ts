import type {
  ForeignActivityProjection,
  ForeignActivityWorkspace,
} from '@canopy/protocol/foreign-activity';
import {
  isSameWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type { SidebarSurfaceSnapshot } from './SidebarSurface';
import type { SnapshotWorkspace } from './worktree-status';

export function contextUpdateKey(context: WorkspaceContext): string {
  return context.kind === 'personal' ? 'personal' : context.organizationId;
}

export function isForeignActivityUpdate(
  workspace: Pick<
    ForeignActivityWorkspace,
    'running' | 'unread' | 'interrupted'
  >,
): boolean {
  return workspace.running > 0 || workspace.unread > 0 || workspace.interrupted;
}

export function contextKeysWithUpdates(
  projection: Pick<ForeignActivityProjection, 'groups'>,
): ReadonlySet<string> {
  return new Set(
    projection.groups
      .filter((group) => group.workspaces.some(isForeignActivityUpdate))
      .map((group) => contextUpdateKey(group.context)),
  );
}

export const CONTEXT_CARRYOVER_LINGER_MS = 30_000;
const CONTEXT_CARRYOVER_COMPLETED_LIMIT = 200;

export interface ContextActivityItem {
  readonly key: string;
  readonly context: WorkspaceContext;
  readonly workspaceId: string;
  readonly name: string;
  readonly active: boolean;
  readonly unread: boolean;
  readonly source?: string;
}

type CarryoverEntryState = 'active' | 'completed-unread' | 'completed-linger';

interface CarryoverEntry {
  readonly item: ContextActivityItem;
  readonly state: CarryoverEntryState;
  readonly changedAt: number;
  readonly interrupted: boolean;
}

export interface ContextCarryoverState {
  readonly context: WorkspaceContext;
  readonly entries: ReadonlyMap<string, CarryoverEntry>;
  readonly unreadSeen: ReadonlyMap<string, boolean>;
}

function isForeign(
  item: ContextActivityItem,
  context: WorkspaceContext,
): boolean {
  return !isSameWorkspaceContext(item.context, context);
}

function withoutExpired(
  entries: Map<string, CarryoverEntry>,
  now: number,
): void {
  for (const [key, entry] of Array.from(entries)) {
    if (isExpired(entry, now)) entries.delete(key);
  }
}

function isExpired(entry: CarryoverEntry, now: number): boolean {
  return (
    entry.state === 'completed-linger' &&
    now - entry.changedAt >= CONTEXT_CARRYOVER_LINGER_MS
  );
}

function boundCompleted(entries: Map<string, CarryoverEntry>): void {
  const completed = Array.from(entries)
    .filter(([, entry]) => entry.state !== 'active')
    .sort(([, left], [, right]) => right.changedAt - left.changedAt);
  for (const [key] of completed.slice(CONTEXT_CARRYOVER_COMPLETED_LIMIT))
    entries.delete(key);
}

export function startContextCarryover(
  context: WorkspaceContext,
  items: readonly ContextActivityItem[],
  now: number,
): ContextCarryoverState {
  const entries = new Map<string, CarryoverEntry>();
  const unreadSeen = new Map<string, boolean>();
  for (const item of items) {
    if (!isForeign(item, context)) continue;
    if (item.active) {
      entries.set(item.key, {
        item,
        state: 'active',
        changedAt: now,
        interrupted: false,
      });
    } else {
      unreadSeen.set(item.key, item.unread);
    }
  }
  return { context, entries, unreadSeen };
}

export function observeContextCarryover(
  state: ContextCarryoverState,
  items: readonly ContextActivityItem[],
  now: number,
  authoritativeSources?: ReadonlySet<string>,
): ContextCarryoverState {
  const authoritative = (item: ContextActivityItem): boolean =>
    authoritativeSources === undefined ||
    (item.source !== undefined && authoritativeSources.has(item.source));
  const entries = new Map(state.entries);
  const unreadSeen = new Map(state.unreadSeen);
  withoutExpired(entries, now);
  const present = new Map<string, ContextActivityItem>();
  for (const item of items) {
    if (isForeign(item, state.context)) present.set(item.key, item);
  }
  for (const [key, entry] of Array.from(entries)) {
    const item = present.get(key);
    if (item === undefined) {
      if (!authoritative(entry.item)) continue;
      if (entry.state === 'active')
        entries.set(key, {
          ...entry,
          state: 'completed-linger',
          changedAt: now,
          interrupted: true,
        });
      else if (entry.state === 'completed-unread') entries.delete(key);
      continue;
    }
    if (item.active) {
      entries.set(key, {
        item,
        state: 'active',
        changedAt: entry.changedAt,
        interrupted: false,
      });
      continue;
    }
    if (entry.state === 'completed-unread' && !item.unread) {
      entries.delete(key);
      unreadSeen.set(key, false);
      continue;
    }
    entries.set(key, {
      item,
      state: item.unread ? 'completed-unread' : 'completed-linger',
      changedAt: entry.state === 'active' ? now : entry.changedAt,
      interrupted: false,
    });
    if (!item.unread) unreadSeen.set(key, false);
  }
  for (const [key, item] of present) {
    if (entries.has(key)) continue;
    if (item.active) {
      entries.set(key, {
        item,
        state: 'active',
        changedAt: now,
        interrupted: false,
      });
      unreadSeen.delete(key);
      continue;
    }
    if (item.unread && unreadSeen.get(key) === false) {
      entries.set(key, {
        item,
        state: 'completed-unread',
        changedAt: now,
        interrupted: false,
      });
      unreadSeen.delete(key);
      continue;
    }
    unreadSeen.set(key, item.unread);
  }
  boundCompleted(entries);
  return { context: state.context, entries, unreadSeen };
}

export function contextCarryoverProjection(
  state: ContextCarryoverState,
  now: number,
): ForeignActivityProjection['groups'] {
  const groups = new Map<string, ForeignActivityProjection['groups'][number]>();
  for (const entry of state.entries.values()) {
    if (isExpired(entry, now)) continue;
    const { item } = entry;
    const groupKey = serializeWorkspaceContext(item.context);
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = { context: item.context, workspaces: [] };
      groups.set(groupKey, group);
    }
    let row = group.workspaces.find(
      (workspace) => workspace.workspaceId === item.workspaceId,
    );
    if (row === undefined) {
      const target = {
        source: 'chat' as const,
        operationId: item.key,
        workspaceId: item.workspaceId,
        worktreeId: item.key,
        resultToken: null,
      };
      row = {
        workspaceId: item.workspaceId,
        name: item.name,
        running: 0,
        unread: 0,
        interrupted: false,
        latestTarget: target,
        stopTargets: [],
      };
      group.workspaces.push(row);
    }
    if (entry.state === 'active') row.running += 1;
    if (entry.state === 'completed-unread') row.unread += 1;
    if (entry.interrupted) row.interrupted = true;
  }
  return Array.from(groups.values());
}

export function contextCarryoverDeadline(
  state: ContextCarryoverState,
  now: number,
): number | null {
  let deadline: number | null = null;
  for (const entry of state.entries.values()) {
    if (entry.state !== 'completed-linger' || isExpired(entry, now)) continue;
    const expires = entry.changedAt + CONTEXT_CARRYOVER_LINGER_MS;
    if (deadline === null || expires < deadline) deadline = expires;
  }
  return deadline;
}

export type ContextActivitySnapshot = Pick<
  SidebarSurfaceSnapshot,
  'workspaces' | 'worktrees' | 'standaloneChats'
>;

const PERSONAL: WorkspaceContext = { kind: 'personal' };

export type ContextActivitySource = 'cloud' | 'remote-control';
const REMOTE_CONTROL_SOURCE: ContextActivitySource = 'remote-control';

export function activitySourceOf(
  backend: SnapshotWorkspace['backend'],
): ContextActivitySource {
  return backend === 'cloud' ? 'cloud' : REMOTE_CONTROL_SOURCE;
}

function workspaceContext(owner: SnapshotWorkspace['owner']): WorkspaceContext {
  return owner === undefined || owner.type === 'personal'
    ? PERSONAL
    : { kind: 'organization', organizationId: owner.organizationId };
}

export function contextActivityItemsFromSnapshot(
  snapshot: ContextActivitySnapshot,
): ContextActivityItem[] {
  const workspaces = new Map<
    string,
    {
      readonly name: string;
      readonly context: WorkspaceContext;
      readonly source: string;
    }
  >();
  for (const workspace of snapshot.workspaces) {
    if (workspace.placeholder !== undefined) continue;
    workspaces.set(workspace.localId, {
      name: workspace.name,
      context: workspaceContext(workspace.owner),
      source: activitySourceOf(workspace.backend),
    });
  }
  const items: ContextActivityItem[] = [];
  for (const worktree of snapshot.worktrees) {
    const workspace = workspaces.get(worktree.workspaceLocalId);
    if (workspace === undefined) continue;
    items.push({
      key: `worktree:${worktree.workspaceLocalId}/${worktree.localId}`,
      context: workspace.context,
      workspaceId: worktree.workspaceLocalId,
      name: workspace.name,
      source: workspace.source,
      active:
        worktree.isStreaming === true ||
        worktree.busy === true ||
        worktree.isRunningRun === true ||
        worktree.pipelineStatus === 'running',
      unread: worktree.hasUnread === true,
    });
  }
  for (const chat of snapshot.standaloneChats) {
    const projectLocalId = chat.projectLocalId;
    const workspace =
      projectLocalId === undefined
        ? { name: 'Chats', context: PERSONAL, source: REMOTE_CONTROL_SOURCE }
        : workspaces.get(projectLocalId);
    if (workspace === undefined) continue;
    items.push({
      key: `chat:${projectLocalId ?? ''}/${chat.localId}`,
      context: workspace.context,
      workspaceId: projectLocalId ?? '',
      name: workspace.name,
      source: workspace.source,
      active: chat.hasActiveChat === true,
      unread: chat.hasUnread === true,
    });
  }
  return items;
}
