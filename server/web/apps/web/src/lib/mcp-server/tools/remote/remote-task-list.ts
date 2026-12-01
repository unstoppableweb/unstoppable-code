import { z } from 'zod';
import {
  selectTaskActiveChats,
  TASK_ACTIVE_CHATS_MAX,
  taskActiveChatSchema,
} from '@canopy/protocol/portable-tasks';
import type {
  AgentProject,
  AgentReadResult,
  AgentTask,
  AgentTaskEntity,
  LiveReadHandle,
  RemoteControlAgentReadService,
} from '@/lib/mcp-server/remotes/reads';
import type { ConnectedHostRoute } from '../../host-tool';
import {
  hostTaskSummarySchema,
  type HostTaskListInput,
  type HostTaskListItem,
  type HostTaskListResult,
} from '../../host-wire/task-chat';
import { connectedOrganizationError } from './connected-organization';
import type { ToolServiceOutcome } from '../../define-tool';
import { resolveOrganizationTarget } from '../../organization-target';
import { filterRemoteTaskIdsForConnection } from '../../remotes/task-origins';
import type { ResolvedRemote } from '../../remotes/types';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  connectedChatBelongsToTask,
  projectRemoteProjects,
  projectConnectedTaskWithChats,
  refreshRemote,
  remoteNotFound,
  remoteReadMetadata,
  resolveProjectIdentity,
  selectedRemoteProjectIds,
  snapshotProjects,
  snapshotTaskEntities,
  snapshotTasks,
  type RemoteReadMetadata,
} from './projection';
import { fitReadPage } from '../hosts/read-result-budget';
import { authorizeRemoteProjects, remoteAgentReads } from './target';
import { reapplyConnectedChatWatchers } from './read-support';

const MAX_CURSOR_ITEMS = 10_000;
// Rows saved before activeChats existed read as having none.
const cursorTaskSchema = hostTaskSummarySchema.safeExtend({
  activeChats: z
    .array(taskActiveChatSchema)
    .max(TASK_ACTIVE_CHATS_MAX)
    .default([]),
});
const taskCursorPayloadSchema = z.strictObject({
  items: z.array(cursorTaskSchema).max(MAX_CURSOR_ITEMS),
  offset: z.number().int().min(1),
  /** The first page could not read chat activity; later pages repeat it. */
  activityUnavailable: z.literal(true).optional(),
});

type TaskData = {
  entities: readonly AgentTaskEntity[];
  chats: readonly AgentTask[];
  projects: ReadonlyMap<string, AgentProject>;
  metadata: RemoteReadMetadata;
  /** The host-wide chat-summaries read failed, so rows show no chat activity. */
  activityUnavailable: boolean;
};
type TaskListBinding = {
  host: HostTaskListInput['host'];
  remoteId: string;
  remoteIdentityId: number;
  remoteSessionId: number;
  projectId: string | null;
  projectLocalId: string | null;
  group:
    | { mode: 'any' }
    | { mode: 'ungrouped' }
    | { mode: 'named'; name: string };
  setup: { mode: 'any' } | { mode: 'exact'; value: string | null };
  lifecycle: string | null;
  activity?: string[];
  origin: 'this_connection' | 'all';
  noCache: boolean;
  selectedProjectIds: string[] | null;
  policy: ServerAuthorizedToolContext['policy'];
};

function taskCursorBinding(
  input: HostTaskListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  projectLocalId: string | null,
  selectedProjectIds: ReadonlySet<string> | null,
): TaskListBinding {
  const group =
    input.group === undefined
      ? { mode: 'any' as const }
      : input.group === null
        ? { mode: 'ungrouped' as const }
        : { mode: 'named' as const, name: input.group };
  const setup =
    input.setup === undefined
      ? { mode: 'any' as const }
      : { mode: 'exact' as const, value: input.setup };
  return {
    host: input.host,
    remoteId: remote.remoteId,
    remoteIdentityId: remote.identityId,
    remoteSessionId: remote.sessionId,
    projectId: input.projectId ?? null,
    projectLocalId,
    group,
    setup,
    lifecycle: input.lifecycle ?? null,
    // Added only when set, so cursors issued without it stay valid.
    ...(input.activity === undefined
      ? {}
      : { activity: [...input.activity].sort() }),
    origin: input.origin ?? 'all',
    noCache: input.noCache ?? false,
    selectedProjectIds:
      selectedProjectIds === null ? null : [...selectedProjectIds].sort(),
    policy: context.policy,
  };
}

function listText(count: number, activityUnavailable: boolean): string {
  const loaded = `Loaded ${count} ${count === 1 ? 'task' : 'tasks'}.`;
  return activityUnavailable
    ? `${loaded} Chat activity could not be read from this host, so running work can show as idle (activityUnavailable). Try again for current activity.`
    : loaded;
}

function invalidCursor(): { ok: false; error: ReturnType<typeof toolError> } {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

function combineLiveMetadata(
  handles: readonly LiveReadHandle[],
): RemoteReadMetadata {
  let observedAt: string | null = null;
  let repliedAt: string | null = null;
  for (const handle of handles) {
    const metadata = remoteReadMetadata(handle);
    if (
      metadata.observedAt !== null &&
      (observedAt === null ||
        Date.parse(metadata.observedAt) < Date.parse(observedAt))
    ) {
      observedAt = metadata.observedAt;
    }
    if (
      metadata.repliedAt !== null &&
      (repliedAt === null ||
        Date.parse(metadata.repliedAt) > Date.parse(repliedAt))
    ) {
      repliedAt = metadata.repliedAt;
    }
  }
  return {
    source: 'live',
    observationKind: 'desktop_rebuilt',
    observedAt,
    repliedAt,
  };
}

async function readLiveTasks(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  service: RemoteControlAgentReadService,
  summariesService: RemoteControlAgentReadService,
  projectLocalId: string | null,
  requireChatActivity: boolean,
): Promise<AgentReadResult<TaskData>> {
  const deadline = new Date(Date.now() + 25_000);
  const primary = await refreshRemote(
    service,
    context,
    remote,
    projectLocalId === null
      ? { scope: 'overview' }
      : { scope: 'workspace', localWorkspaceId: projectLocalId },
    deadline,
  );
  if (!primary.ok) return primary;

  // A workspace read already carries that project's chat summaries. A
  // host-wide list reads them batched for every worktree, which the direct
  // path serves (untargeted `includeChatSummaries`), so rows carry activity.
  // Without an activity filter a failed read only costs that detail, and the
  // rows read as idle, as they did before this read existed.
  let chatSummaries: LiveReadHandle | null = null;
  if (projectLocalId === null) {
    const result = await refreshRemote(
      summariesService,
      context,
      remote,
      { scope: 'worktree_chat_summaries' },
      deadline,
    );
    if (!result.ok && requireChatActivity) return result;
    chatSummaries = result.ok ? result.value : null;
  }

  const entities = snapshotTaskEntities(primary.value);
  const projectMap = new Map(
    snapshotProjects(primary.value).map((project) => [
      project.localWorkspaceId,
      project,
    ]),
  );
  const fallbackHandles: LiveReadHandle[] = [];
  const missingWorkspaceIds = new Set(
    entities.flatMap((entity) =>
      projectMap.has(entity.localWorkspaceId) ? [] : [entity.localWorkspaceId],
    ),
  );
  for (const localWorkspaceId of missingWorkspaceIds) {
    const result = await refreshRemote(
      service,
      context,
      remote,
      { scope: 'workspace', localWorkspaceId },
      deadline,
    );
    if (!result.ok) return result;
    fallbackHandles.push(result.value);
    for (const project of snapshotProjects(result.value)) {
      projectMap.set(project.localWorkspaceId, project);
    }
  }
  if (projectLocalId !== null && !projectMap.has(projectLocalId)) {
    return remoteNotFound();
  }

  const handles = [
    primary.value,
    ...fallbackHandles,
    ...(chatSummaries === null ? [] : [chatSummaries]),
  ];
  const chatsByIdentity = new Map<string, AgentTask>();
  for (const handle of handles) {
    for (const chat of snapshotTasks(handle)) {
      chatsByIdentity.set(
        JSON.stringify([
          chat.kind,
          chat.localWorkspaceId,
          chat.localWorktreeId,
          chat.localChatId,
        ]),
        chat,
      );
    }
  }
  const watcherEntities = handles.flatMap((handle) => handle.snapshot.entities);
  return {
    ok: true,
    value: {
      entities,
      chats: reapplyConnectedChatWatchers(
        [...chatsByIdentity.values()],
        watcherEntities,
      ),
      projects: projectMap,
      metadata: combineLiveMetadata(handles),
      activityUnavailable: projectLocalId === null && chatSummaries === null,
    },
  };
}

async function projectTaskRows(
  input: HostTaskListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  data: TaskData,
  projectLocalId: string | null,
  selectedProjectIds: ReadonlySet<string> | null,
): Promise<HostTaskListItem[]> {
  const items: HostTaskListItem[] = [];
  for (const entity of data.entities) {
    if (projectLocalId !== null && entity.localWorkspaceId !== projectLocalId) {
      continue;
    }
    const project = data.projects.get(entity.localWorkspaceId);
    if (project === undefined) continue;
    const localChats = data.chats.filter((chat) =>
      connectedChatBelongsToTask(chat, entity),
    );
    const projected = await projectConnectedTaskWithChats(
      context,
      remote,
      entity,
      project,
      localChats,
      data.metadata,
    );
    if (projected === null || projected.task.lifecycle === 'deleted') continue;
    const summary = projected.task;
    if (
      selectedProjectIds !== null &&
      !selectedProjectIds.has(summary.projectId)
    ) {
      continue;
    }
    if (
      input.group !== undefined &&
      (input.group === null
        ? summary.group !== null
        : summary.group?.name !== input.group)
    ) {
      continue;
    }
    if (input.setup !== undefined && summary.setup !== input.setup) continue;
    if (
      input.lifecycle !== undefined &&
      summary.lifecycle !== input.lifecycle
    ) {
      continue;
    }
    if (
      input.activity !== undefined &&
      !input.activity.includes(summary.activity.status)
    ) {
      continue;
    }
    items.push({
      ...summary,
      host: input.host,
      activeChats: selectTaskActiveChats(projected.chats),
    });
  }
  return items.sort(
    (left, right) =>
      left.projectId.localeCompare(right.projectId) ||
      left.taskId.localeCompare(right.taskId),
  );
}

async function pinnedRowsAreVisible(
  input: HostTaskListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  items: readonly HostTaskListItem[],
  selectedProjectIds: ReadonlySet<string> | null,
): Promise<
  | { ok: true; visible: boolean }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const hidden: { ok: true; visible: false } = { ok: true, visible: false };
  // Cheapest checks first; the one live read runs only when all else passed.
  for (const item of items) {
    if (
      item.host !== input.host ||
      (selectedProjectIds !== null && !selectedProjectIds.has(item.projectId))
    ) {
      return hidden;
    }
  }
  const localIds = new Map<string, string>();
  for (const projectId of new Set(items.map((item) => item.projectId))) {
    const localWorkspaceId = await resolveProjectIdentity(
      context,
      remote,
      projectId,
    );
    if (localWorkspaceId === null) return hidden;
    localIds.set(projectId, localWorkspaceId);
  }
  const organizationIds = new Set(
    items.flatMap((item) =>
      item.organizationId === null ? [] : [item.organizationId],
    ),
  );
  for (const organizationId of organizationIds) {
    const organization = await resolveOrganizationTarget(
      context,
      organizationId,
      { access: 'read', minRole: null },
    );
    if (
      !organization.ok ||
      organization.organization.externalId !== organizationId
    ) {
      return hidden;
    }
  }
  // A failed read is its own retryable error, never a dead cursor.
  const authorized = await authorizeRemoteProjects(
    context,
    remote,
    [...localIds.values()],
    { requireAll: true },
  );
  if (!authorized.ok) return authorized;
  for (const [projectId, localWorkspaceId] of localIds) {
    if (authorized.scopes.get(localWorkspaceId)?.projectId !== projectId) {
      return hidden;
    }
  }
  return { ok: true, visible: true };
}

async function runTaskList(
  input: HostTaskListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskListResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  // Archived tasks leave the live projection, and archive entries are not read
  // yet, so an archived filter would always return an empty page.
  if (input.lifecycle === 'archived') {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'Listing archived tasks is not available for this host yet.',
      ),
    };
  }
  try {
    const selectedProjectIds = selectedRemoteProjectIds(context, remote);
    const projectLocalId =
      input.projectId === undefined
        ? null
        : await resolveProjectIdentity(context, remote, input.projectId);
    if (input.projectId !== undefined && projectLocalId === null) {
      return remoteNotFound();
    }
    if (
      input.projectId !== undefined &&
      selectedProjectIds !== null &&
      !selectedProjectIds.has(input.projectId)
    ) {
      return remoteNotFound();
    }

    const binding = taskCursorBinding(
      input,
      context,
      remote,
      projectLocalId,
      selectedProjectIds,
    );
    if (input.cursor !== undefined) {
      const parsed = taskCursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: 'task_list',
          cursor: input.cursor,
          binding,
        }),
      );
      if (!parsed.success || parsed.data.offset >= parsed.data.items.length) {
        return invalidCursor();
      }
      const pinned = await pinnedRowsAreVisible(
        input,
        context,
        remote,
        parsed.data.items,
        selectedProjectIds,
      );
      if (!pinned.ok) return pinned;
      if (!pinned.visible) return invalidCursor();
      const page = parsed.data.items.slice(
        parsed.data.offset,
        parsed.data.offset + input.limit,
      );
      const fitted = fitReadPage(page, (candidate) => ({
        structuredContent: {
          host: input.host,
          items: candidate,
          nextCursor:
            parsed.data.offset + candidate.length < parsed.data.items.length
              ? '00000000-0000-4000-8000-000000000000'
              : null,
          ...(parsed.data.activityUnavailable === true
            ? { activityUnavailable: true }
            : {}),
        },
        text: listText(
          candidate.length,
          parsed.data.activityUnavailable === true,
        ),
      }));
      if (fitted === null) {
        return {
          ok: false,
          error: toolError(
            'resource_exhausted',
            'The result is larger than this server returns in one call.',
          ),
        };
      }
      const nextOffset = parsed.data.offset + fitted.items.length;
      const nextCursor =
        nextOffset < parsed.data.items.length
          ? await createToolCursor(context, {
              toolName: 'task_list',
              binding,
              payload: { ...parsed.data, offset: nextOffset },
            })
          : null;
      return {
        ok: true,
        output: {
          host: input.host,
          items: fitted.items,
          nextCursor,
          ...(parsed.data.activityUnavailable === true
            ? { activityUnavailable: true as const }
            : {}),
        },
        text: listText(
          fitted.items.length,
          parsed.data.activityUnavailable === true,
        ),
      };
    }

    const service = remoteAgentReads(remote, {
      chargeRefreshes: input.noCache === true,
    });
    // One list is one charged live read: the chat summaries that complete a
    // host-wide list are not charged again.
    const summariesService =
      input.noCache === true ? remoteAgentReads(remote) : service;
    // A direct remote has no server-held copy: every read is live.
    const data = await readLiveTasks(
      context,
      remote,
      service,
      summariesService,
      projectLocalId,
      input.activity !== undefined,
    );
    if (!data.ok) return data;

    if (projectLocalId !== null) {
      const requestedProject = data.value.projects.get(projectLocalId);
      if (requestedProject === undefined) return remoteNotFound();
      const [project] = await projectRemoteProjects(
        context,
        remote,
        [requestedProject],
        data.value.metadata,
      );
      if (project === undefined || project.projectId !== input.projectId) {
        return remoteNotFound();
      }
    }

    const projected = await projectTaskRows(
      input,
      context,
      remote,
      data.value,
      projectLocalId,
      selectedProjectIds,
    );
    const connectionTaskIds =
      (input.origin ?? 'all') === 'this_connection'
        ? await filterRemoteTaskIdsForConnection(
            context,
            remote,
            projected.map((item) => item.taskId),
          )
        : null;
    const filtered =
      connectionTaskIds === null
        ? projected
        : projected.filter((item) => connectionTaskIds.has(item.taskId));
    const firstPage = filtered.slice(0, input.limit);
    const fitted = fitReadPage(firstPage, (candidate) => ({
      structuredContent: {
        host: input.host,
        items: candidate,
        nextCursor:
          candidate.length < filtered.length
            ? '00000000-0000-4000-8000-000000000000'
            : null,
        ...(data.value.activityUnavailable
          ? { activityUnavailable: true }
          : {}),
      },
      text: listText(candidate.length, data.value.activityUnavailable),
    }));
    if (fitted === null) {
      return {
        ok: false,
        error: toolError(
          'resource_exhausted',
          'The result is larger than this server returns in one call.',
        ),
      };
    }
    const nextCursor =
      fitted.items.length < filtered.length
        ? await createToolCursor(context, {
            toolName: 'task_list',
            binding,
            payload: {
              items: filtered,
              offset: fitted.items.length,
              ...(data.value.activityUnavailable
                ? { activityUnavailable: true }
                : {}),
            },
          })
        : null;
    return {
      ok: true,
      output: {
        host: input.host,
        items: fitted.items,
        nextCursor,
        ...(data.value.activityUnavailable
          ? { activityUnavailable: true as const }
          : {}),
      },
      text: listText(fitted.items.length, data.value.activityUnavailable),
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Tasks could not be loaded.'),
    };
  }
}

export const connectedTaskListRoute: ConnectedHostRoute<
  HostTaskListInput,
  HostTaskListResult
> = {
  connected: runTaskList,
};
