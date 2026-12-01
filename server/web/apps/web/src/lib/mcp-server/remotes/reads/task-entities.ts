import { worktreeLocalIdFromParent } from '@canopy/protocol/remote-control/shell';
import { readProjectedSidebarItemGroups } from '@canopy/protocol/sidebar';
import { isRecord } from './snapshot';
import type { AgentTask, AgentTaskEntity } from './types';

type Entity = {
  entityType: string;
  localId: string;
  parentLocalId?: string;
  payload: unknown;
};

function string(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function observedAt(payload: Readonly<Record<string, unknown>>): string | null {
  const value = string(payload.observedAt) ?? string(payload.generatedAt);
  return value !== null && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}

/** Preserve container facts independently of whether it currently has chats. */
export function projectRemoteControlAgentTaskEntities(
  entities: readonly Entity[],
): AgentTaskEntity[] {
  const tasks = new Map<string, AgentTaskEntity>();
  for (const entity of entities) {
    if (!isRecord(entity.payload)) continue;
    const payload = entity.payload;
    let kind: AgentTaskEntity['kind'];
    let localWorkspaceId: string | null;
    let localTaskId: string | null;
    let title: string;
    if (entity.entityType === 'worktree') {
      kind = 'worktree';
      localWorkspaceId =
        string(payload.workspaceLocalId) ?? string(entity.parentLocalId);
      localTaskId = entity.localId;
      title =
        string(payload.label) ??
        string(payload.name) ??
        string(payload.branch) ??
        'Untitled task';
    } else if (entity.entityType === 'standalone_chat') {
      kind = 'work_entry';
      localWorkspaceId =
        string(payload.projectLocalId) ?? string(entity.parentLocalId);
      localTaskId = string(payload.workEntryId) ?? entity.localId;
      title =
        string(payload.workEntryTitle) ??
        string(payload.title) ??
        'Untitled task';
    } else continue;
    if (localWorkspaceId === null || localTaskId === null) continue;
    const key = JSON.stringify([kind, localWorkspaceId, localTaskId]);
    const prior = tasks.get(key);
    const sourcePayload: Record<string, unknown> = {
      ...prior?.sourcePayload,
      ...payload,
    };
    if (kind === 'work_entry') {
      // Each chat can carry an older projection of its shared container.
      for (const field of [
        'workEntryLastMessageAt',
        'workEntryLastTouchedAt',
      ]) {
        const timestamps = [prior?.sourcePayload[field], payload[field]]
          .flatMap((value) => {
            const timestamp = string(value);
            return timestamp !== null && Number.isFinite(Date.parse(timestamp))
              ? [timestamp]
              : [];
          })
          .sort((left, right) => Date.parse(right) - Date.parse(left));
        const latest = timestamps[0];
        if (latest !== undefined) sourcePayload[field] = latest;
      }
    }
    tasks.set(key, {
      kind,
      localWorkspaceId,
      localTaskId,
      title: prior?.title ?? title,
      sourcePayload,
      observedAt: observedAt(payload) ?? prior?.observedAt ?? null,
    });
  }
  return [...tasks.values()].map((task) => {
    const workspace = entities.find(
      (entity) =>
        entity.entityType === 'workspace' &&
        entity.localId === task.localWorkspaceId,
    );
    if (
      workspace === undefined ||
      !isRecord(workspace.payload) ||
      !Array.isArray(workspace.payload.itemGroups)
    )
      return task;
    const groups = readProjectedSidebarItemGroups(workspace.payload.itemGroups);
    const ancestors = new Set<string>();
    let localId = task.localTaskId;
    let group = groups.find((candidate) =>
      candidate.memberIds.includes(localId),
    );
    while (
      group === undefined &&
      task.kind === 'worktree' &&
      !ancestors.has(localId)
    ) {
      ancestors.add(localId);
      const ancestor = tasks.get(
        JSON.stringify(['worktree', task.localWorkspaceId, localId]),
      );
      const parent = string(
        ancestor?.sourcePayload.branchGroupingParentWorktreeId,
      );
      if (parent === null) break;
      localId = parent;
      group = groups.find((candidate) => candidate.memberIds.includes(localId));
    }
    return {
      ...task,
      sourcePayload: {
        ...task.sourcePayload,
        group:
          group === undefined ? null : { name: group.name, color: group.color },
      },
    };
  });
}

/** Watcher projections are separate entities, scoped to the subscribing chat. */
export function withRemoteControlAgentWatchers(
  chat: AgentTask,
  entities: readonly Entity[],
): AgentTask {
  const watchersById = new Map<string, Readonly<Record<string, unknown>>>();
  for (const entity of entities) {
    if (entity.entityType !== 'watcher' || !isRecord(entity.payload)) continue;
    const payload = entity.payload;
    if (
      payload.chatId !== chat.localChatId ||
      payload.projectId !== chat.localWorkspaceId
    )
      continue;
    const localContainerId =
      chat.kind === 'standalone' ? chat.localWorkEntryId : chat.localWorktreeId;
    const worktreeId =
      string(payload.worktreeId) ??
      worktreeLocalIdFromParent(
        entity.parentLocalId,
        chat.localWorkspaceId ?? '',
      );
    if (worktreeId !== localContainerId) continue;
    watchersById.set(entity.localId, payload);
  }
  const watchers = [...watchersById.values()];
  if (watchers.length === 0) return chat;
  return { ...chat, statusInputs: { ...chat.statusInputs, watchers } };
}
