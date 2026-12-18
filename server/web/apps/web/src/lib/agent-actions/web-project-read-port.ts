// ---------------------------------------------------------------------------
// The projects family's discovery and read actions for cloud chat agents
// (CAN-6307): `projects.list`, `projects.list_tasks`,
// `projects.list_task_chats`, `projects.get_last_user_message`,
// `projects.get_last_agent_response` and `projects.read_history`.
//
// Every read runs as the calling chat's owner over the cloud services the
// sidebar and transcripts use: the owner's live projects, tasks and chats
// come from `listWorkspaces`, a chat's messages from its owned transcript.
// Desktop's same-owner rule applies: a project whose saved owner is not the
// calling chat's project's owner is never listed, and reads as `not_found`
// like a project that does not exist. A cloud task is its root chat, as the
// environment actions name it. Like desktop, only retained (live) tasks and
// chats are discovered and read.
//
// The writes (CAN-6308) are `web-project-write-port.ts`, which resolves its
// targets with the same helpers; the bot actions stay desktop-only.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  AgentPortError,
  type AgentActionResponse,
  type AgentChatState,
  type AgentJson,
  type AgentProjectBotPort,
  type BotAction,
  type ProjectAction,
} from '@canopy/agent-actions';
import {
  PROJECT_READ_MESSAGE_MAX_CHARS,
  type ProjectDiscoveryAction,
  type ProjectReadAction,
  type ProjectsListAction,
  type ProjectsListTaskChatsAction,
  type ProjectsListTasksAction,
  type ProjectsReadHistoryAction,
} from '@canopy/agent-actions/families/projects/actions';
import type {
  CloudChatSummary,
  CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import type { CloudCoreMessage } from '@/lib/cloud/core-wire';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import type { WebAgentActionHost } from './host-context';

/** The cloud reads the port composes, as one user; injectable for tests. */
export interface WebProjectReadSource {
  /** The user's live projects with their live chats, as the sidebar lists them. */
  listProjects(userId: number): Promise<readonly CloudWorkspaceSummary[]>;
  /**
   * The observed state of each of the user's live chats named, by chat id.
   * Each costs a Core status read, so only a page's chats are observed.
   */
  chatStates(
    userId: number,
    chatIds: readonly string[],
  ): Promise<ReadonlyMap<string, AgentChatState>>;
  /**
   * A live chat's messages, oldest first: the newest `limit`, or the whole
   * transcript, and whether older history could all be read. Null when it is
   * not the user's live chat.
   */
  messages(
    userId: number,
    chatId: string,
    limit?: number,
  ): Promise<ChatMessages | null>;
  /**
   * The outcomes of a live chat's recent turns, read when called: a turn
   * the transcript read before it holds is either here or older than the
   * conversation's recent window. A chat without turn records (protocol v1)
   * reports `recorded: false`. Null when it is not the user's live chat.
   */
  turnOutcomes(userId: number, chatId: string): Promise<TurnOutcomes | null>;
}

/** Turn ids and the reply ids they wrote, completed or not. */
export interface TurnIds {
  readonly turnIds: ReadonlySet<string>;
  readonly messageIds: ReadonlySet<string>;
}

/** A chat's recent turns by outcome. */
export type TurnOutcomes =
  | { readonly recorded: false }
  | {
      readonly recorded: true;
      readonly completed: TurnIds;
      readonly unfinished: TurnIds;
    };

/** A chat's messages, and false when older ones could not be read. */
export interface ChatMessages {
  readonly messages: readonly CloudCoreMessage[];
  readonly complete: boolean;
}

export const WEB_PROJECT_READ_SOURCE: WebProjectReadSource = {
  // Loaded lazily: the cloud services bring the persistence layer and Core.
  listProjects: async (userId) =>
    (await import('@/lib/cloud/cloud-service')).listWorkspaces(userId),
  chatStates: async (userId, chatIds) =>
    (await import('./cloud-agent-backend')).observeCloudChatStates(
      userId,
      chatIds,
    ),
  messages: async (userId, chatId, limit) => {
    const { getOwnedChat, readChatMessageHistory } =
      await import('@/lib/cloud/cloud-service');
    const chat = await getOwnedChat(userId, chatId);
    if (chat === null) return null;
    return readChatMessageHistory(
      chat,
      limit === undefined ? undefined : { limit, direction: 'backward' },
    );
  },
  turnOutcomes: async (userId, chatId) => {
    const { getOwnedChat } = await import('@/lib/cloud/cloud-service');
    const chat = await getOwnedChat(userId, chatId);
    if (chat === null) return null;
    if (chat.protocolVersion !== 2) return { recorded: false };
    const { loadOwnedConversationSnapshot } =
      await import('@/lib/cloud/cloud-conversation-service');
    const { snapshot } = await loadOwnedConversationSnapshot(chat);
    const ids = (completed: boolean): TurnIds => {
      const turns = snapshot.turns.filter(
        (turn) => (turn.status === 'COMPLETED') === completed,
      );
      return {
        turnIds: new Set(turns.map((turn) => turn.turnId)),
        messageIds: new Set(
          turns.flatMap((turn) =>
            turn.assistantMessageId === null ? [] : [turn.assistantMessageId],
          ),
        ),
      };
    };
    return { recorded: true, completed: ids(true), unfinished: ids(false) };
  },
};

/** Messages a last-message read looks at before reading the whole chat. */
const LAST_MESSAGE_WINDOW = 50;

type Owner =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

function ownerOf(organizationId: string | null | undefined): Owner {
  return organizationId === null || organizationId === undefined
    ? { kind: 'personal' }
    : { kind: 'organization', organizationId };
}

function sameOwner(left: Owner, right: Owner): boolean {
  return left.kind === 'personal'
    ? right.kind === 'personal'
    : right.kind === 'organization' &&
        left.organizationId === right.organizationId;
}

/** The calling chat's project owner, which bounds everything it may read. */
function callerOwner(host: WebAgentActionHost): Owner {
  return ownerOf(host.chat.workspaceOwnerOrganization?.externalId);
}

function projectNotFound(): AgentPortError {
  return new AgentPortError('not_found', 'The project was not found.');
}

function taskNotFound(): AgentPortError {
  return new AgentPortError('not_found', 'The task was not found.');
}

function chatNotFound(): AgentPortError {
  return new AgentPortError('not_found', 'The chat was not found.');
}

function unsupportedFilter(field: string): AgentPortError {
  return new AgentPortError(
    'unsupported_filter',
    `${field} isn't available for cloud projects yet.`,
  );
}

/**
 * A result as the JSON an agent gets: optional fields left out exactly as
 * serialization leaves them out.
 */
function jsonResult(value: unknown): AgentJson {
  return jsonValue(JSON.parse(JSON.stringify(value)));
}

function jsonValue(value: unknown): AgentJson {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(jsonValue);
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, jsonValue(field)]),
    );
  throw new AgentPortError('execution_failed', 'The result is not JSON.');
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

/** A sorted copy of array filters, so their order never changes a binding. */
function normalized(value: unknown): unknown {
  if (Array.isArray(value))
    return value
      .map(normalized)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, field]) => [key, normalized(field)]),
    );
  return value;
}

/**
 * What a cursor belongs to: the user, the caller's owner and every field of
 * the action but the cursor itself, so a continuation must repeat them.
 */
function cursorBinding(
  host: WebAgentActionHost,
  action: ProjectDiscoveryAction | ProjectsReadHistoryAction,
): string {
  const { cursor: _cursor, ...query } = action;
  void _cursor;
  return digest(
    normalized({ user: host.user.id, owner: callerOwner(host), query }),
  );
}

function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...value })).toString('base64url');
}

function decodeCursor(cursor: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    value = null;
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Reflect.get(value, 'v') !== 1
  )
    throw new AgentPortError(
      'cursor_expired',
      'This cursor is not valid. Restart from the first page without a cursor.',
    );
  return Object.fromEntries(Object.entries(value));
}

function contextChanged(): AgentPortError {
  return new AgentPortError(
    'cursor_context_changed',
    'This listing changed. Restart from the first page without a cursor, keeping the same target and filters.',
  );
}

interface DiscoveryRow {
  readonly id: string;
  readonly sortKey: string;
}

/**
 * One page of sorted rows, with desktop's page fields. The cursor pins the
 * listing it came from by a fingerprint of its ids, so a resume after the
 * listing changed restarts rather than skipping or repeating rows.
 */
function pageRows<T extends DiscoveryRow>(
  rows: readonly T[],
  action: ProjectDiscoveryAction,
  binding: string,
  generatedAt: string,
): {
  items: T[];
  returned: number;
  totalMatches: number;
  nextCursor: string | null;
  generatedAt: string;
  revision: string;
} {
  const direction = action.order === 'asc' ? 1 : -1;
  const sorted = [...rows].sort(
    (left, right) =>
      direction *
      (left.sortKey.localeCompare(right.sortKey) ||
        left.id.localeCompare(right.id)),
  );
  const revision = digest(sorted.map((row) => row.id));
  let offset = 0;
  if (action.cursor !== undefined) {
    const cursor = decodeCursor(action.cursor);
    const at = cursor.offset;
    if (
      cursor.binding !== binding ||
      cursor.revision !== revision ||
      typeof at !== 'number' ||
      !Number.isSafeInteger(at) ||
      at <= 0 ||
      at > sorted.length
    )
      throw contextChanged();
    offset = at;
  }
  const end = offset + action.pageSize;
  const items = sorted.slice(offset, end);
  return {
    items,
    returned: items.length,
    totalMatches: sorted.length,
    nextCursor:
      end < sorted.length
        ? encodeCursor({ binding, revision, offset: end })
        : null,
    generatedAt,
    revision,
  };
}

/** Whether a row's name or title matches the action's `query` and `name`. */
function matchesText(
  action: { readonly query?: string; readonly name?: string },
  id: string,
  text: string,
  extra: readonly string[] = [],
): boolean {
  const name = action.name?.toLocaleLowerCase();
  if (name !== undefined && text.toLocaleLowerCase() !== name) return false;
  const query = action.query?.toLocaleLowerCase();
  return (
    query === undefined ||
    [id, text, ...extra].some((value) =>
      value.toLocaleLowerCase().includes(query),
    )
  );
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function projectType(project: CloudWorkspaceSummary): 'code' | 'cowork' {
  return project.executionKind === 'REPOSITORY' ? 'code' : 'cowork';
}

function projectReadiness(
  project: CloudWorkspaceSummary,
): 'ready' | 'pending' | 'unavailable' {
  if (projectType(project) === 'cowork') return 'ready';
  const state = project.repository?.provisioningState;
  if (state === 'READY') return 'ready';
  return state === 'PENDING' ? 'pending' : 'unavailable';
}

/** The tasks of a project: its root chats, each with its tabs. */
function projectTasks(project: CloudWorkspaceSummary): {
  readonly root: CloudChatSummary;
  readonly chats: readonly CloudChatSummary[];
}[] {
  const tabs = new Map<string, CloudChatSummary[]>();
  for (const chat of project.chats) {
    if (chat.taskChatExternalId === null) continue;
    const list = tabs.get(chat.taskChatExternalId) ?? [];
    list.push(chat);
    tabs.set(chat.taskChatExternalId, list);
  }
  return project.chats
    .filter((chat) => chat.taskChatExternalId === null)
    .map((root) => ({
      root,
      chats: [root, ...(tabs.get(root.externalId) ?? [])],
    }));
}

function chatTitle(chat: CloudChatSummary): string {
  return chat.title?.trim() || 'New chat';
}

/** The repository worktree a code task's root chat runs in, if any. */
function taskWorktree(
  project: CloudWorkspaceSummary,
  root: CloudChatSummary,
): { readonly label: string | null; readonly branchName: string } | null {
  const worktree = (project.worktrees ?? []).find(
    (candidate) => candidate.externalId === root.worktreeId,
  );
  const branchName = worktree?.repositories[0]?.branchName;
  return worktree === undefined || branchName === undefined
    ? null
    : { label: worktree.label, branchName };
}

function taskTitle(
  project: CloudWorkspaceSummary,
  root: CloudChatSummary,
): string {
  const worktree = taskWorktree(project, root);
  return (
    root.title?.trim() || worktree?.label || worktree?.branchName || 'New chat'
  );
}

/** The caller's owner's live projects, as the sidebar lists them. */
async function callerOwnerProjects(
  source: Pick<WebProjectReadSource, 'listProjects'>,
  host: WebAgentActionHost,
): Promise<readonly CloudWorkspaceSummary[]> {
  const owner = callerOwner(host);
  return (await source.listProjects(host.user.id)).filter((project) =>
    sameOwner(ownerOf(project.ownerOrganizationId), owner),
  );
}

/**
 * One of the caller's owner's live projects. Any other project, including
 * one that does not exist, is the same `not_found`.
 */
export async function callerOwnerProject(
  source: Pick<WebProjectReadSource, 'listProjects'>,
  host: WebAgentActionHost,
  projectId: string,
): Promise<CloudWorkspaceSummary> {
  if (!isUuid(projectId)) throw projectNotFound();
  const id = canonicalizeUuid(projectId);
  const project = (await callerOwnerProjects(source, host)).find(
    (candidate) => candidate.externalId === id,
  );
  if (project === undefined) throw projectNotFound();
  return project;
}

/**
 * A live task of a project, by its root chat's id, with its live chats;
 * `not_found` for any other.
 */
export function projectTask(
  project: CloudWorkspaceSummary,
  taskId: string,
): {
  readonly root: CloudChatSummary;
  readonly chats: readonly CloudChatSummary[];
} {
  if (!isUuid(taskId)) throw taskNotFound();
  const id = canonicalizeUuid(taskId);
  const task = projectTasks(project).find(({ root }) => root.externalId === id);
  if (task === undefined) throw taskNotFound();
  return task;
}

/** A live chat of a task, by id; `not_found` for any other. */
export function taskChat(
  task: { readonly chats: readonly CloudChatSummary[] },
  chatId: string,
): CloudChatSummary {
  if (!isUuid(chatId)) throw chatNotFound();
  const id = canonicalizeUuid(chatId);
  const chat = task.chats.find((candidate) => candidate.externalId === id);
  if (chat === undefined) throw chatNotFound();
  return chat;
}

export interface WebProjectReadPortOptions {
  readonly source?: WebProjectReadSource;
  readonly now?: () => Date;
}

/**
 * The projects family's discovery and reads for a cloud chat agent, as its
 * owner. The family runs the writes through `createWebProjectWrites`
 * instead; a write that reaches this port, and every bot action, answers
 * `unsupported_action`.
 */
export function createWebProjectReadPort(
  options: WebProjectReadPortOptions = {},
): AgentProjectBotPort<WebAgentActionHost> {
  const source = options.source ?? WEB_PROJECT_READ_SOURCE;
  const now = options.now ?? ((): Date => new Date());

  const ownedProjects = (
    host: WebAgentActionHost,
  ): Promise<readonly CloudWorkspaceSummary[]> =>
    callerOwnerProjects(source, host);
  const ownedProject = (
    host: WebAgentActionHost,
    projectId: string,
  ): Promise<CloudWorkspaceSummary> =>
    callerOwnerProject(source, host, projectId);

  async function listProjects(
    host: WebAgentActionHost,
    action: ProjectsListAction,
  ): Promise<AgentJson> {
    const generatedAt = now().toISOString();
    const rows = (await ownedProjects(host))
      .map((project) => {
        const type = projectType(project);
        const purpose: 'project' | 'chats' =
          project.chatsHome === true ? 'chats' : 'project';
        const owner = ownerOf(project.ownerOrganizationId);
        const taskCount = projectTasks(project).length;
        const repository = project.repository;
        const name = project.name;
        return {
          id: project.externalId,
          sortKey:
            action.sort === 'name'
              ? name.toLocaleLowerCase()
              : iso(project.createdAtMs),
          type,
          purpose,
          owner,
          isDefault: project.chatsHome === true,
          readiness: projectReadiness(project),
          row: {
            projectId: project.externalId,
            purpose,
            name,
            displayName: name,
            ...(project.description === null
              ? {}
              : { description: project.description }),
            createdAt: iso(project.createdAtMs),
            ...(project.color === null ? {} : { color: project.color }),
            isDefault: project.chatsHome === true,
            readiness: projectReadiness(project),
            owner,
            countsAvailable: true,
            taskCount,
            activeTaskCount: taskCount,
            doneTaskCount: 0,
            type,
            details:
              type === 'code'
                ? {
                    kind: 'code',
                    repoCount:
                      repository === null || repository === undefined
                        ? 0
                        : 1 + (repository.children?.length ?? 0),
                    repos:
                      repository === null || repository === undefined
                        ? []
                        : [
                            {
                              name: repository.fullName,
                              source: 'github',
                              // Lowercase owner/name, as desktop reads it from
                              // a checkout's origin.
                              githubRepository:
                                repository.fullName.toLowerCase(),
                            },
                          ],
                  }
                : { kind: 'cowork' },
          },
        };
      })
      .filter(
        (row) =>
          matchesText(action, row.id, row.row.name, [
            row.row.description ?? '',
          ]) &&
          (action.types === undefined || action.types.includes(row.type)) &&
          (action.purposes === undefined ||
            action.purposes.includes(row.purpose)) &&
          (action.readiness === undefined ||
            action.readiness.includes(row.readiness)) &&
          (action.owner === undefined || sameOwner(action.owner, row.owner)) &&
          (action.includeDefault || !row.isDefault),
      );
    const page = pageRows(
      rows,
      action,
      cursorBinding(host, action),
      generatedAt,
    );
    return jsonResult({ ...page, items: page.items.map((item) => item.row) });
  }

  async function listTasks(
    host: WebAgentActionHost,
    action: ProjectsListTasksAction,
  ): Promise<AgentJson> {
    if (action.retentionStates.includes('archived'))
      throw unsupportedFilter('Archived retention');
    if (action.hasRunningChats !== undefined)
      throw unsupportedFilter('hasRunningChats');
    const project = await ownedProject(host, action.projectId);
    const type = projectType(project);
    if (type === 'code' && action.pinned !== undefined)
      throw new AgentPortError(
        'unsupported_filter',
        'pinned is only supported for work_entry tasks in cowork projects.',
      );
    if (type === 'cowork' && action.branchName !== undefined)
      throw new AgentPortError(
        'unsupported_filter',
        'branchName is only supported for worktree tasks in code projects.',
      );
    const generatedAt = now().toISOString();
    const rows = projectTasks(project)
      .map(({ root, chats }) => {
        const title = taskTitle(project, root);
        const worktree = taskWorktree(project, root);
        return {
          id: root.externalId,
          sortKey:
            action.sort === 'title'
              ? title.toLocaleLowerCase()
              : iso(root.createdAtMs),
          branchName: worktree?.branchName ?? null,
          row: {
            projectId: project.externalId,
            taskId: root.externalId,
            title,
            status: 'active',
            retentionState: 'retained',
            createdAt: iso(root.createdAtMs),
            chatCount: chats.length,
            hasRunningChats: null,
            ...(type === 'code'
              ? {
                  kind: 'worktree',
                  details: {
                    kind: 'worktree',
                    branchName: worktree?.branchName ?? null,
                  },
                }
              : {
                  kind: 'work_entry',
                  details: { kind: 'work_entry', pinned: false },
                }),
          },
        };
      })
      .filter(
        (row) =>
          matchesText(action, row.id, row.row.title) &&
          (action.statuses === undefined ||
            action.statuses.includes('active')) &&
          (action.pinned === undefined || action.pinned === false) &&
          (action.branchName === undefined ||
            row.branchName?.toLocaleLowerCase() ===
              action.branchName.toLocaleLowerCase()),
      );
    const page = pageRows(
      rows,
      action,
      cursorBinding(host, action),
      generatedAt,
    );
    return jsonResult({
      ...page,
      items: page.items.map((item) => item.row),
      projectId: project.externalId,
      projectType: type,
    });
  }

  async function listTaskChats(
    host: WebAgentActionHost,
    action: ProjectsListTaskChatsAction,
  ): Promise<AgentJson> {
    if (action.retentionStates.includes('archived'))
      throw unsupportedFilter('Archived retention');
    for (const [field, value] of [
      ['runtimeStates', action.runtimeStates],
      ['providerTypes', action.providerTypes],
      ['executionHarnesses', action.executionHarnesses],
      ['hasQueuedMessages', action.hasQueuedMessages],
    ] as const)
      if (value !== undefined) throw unsupportedFilter(field);
    const project = await ownedProject(host, action.projectId);
    let tasks = projectTasks(project);
    let taskId: string | undefined;
    if (action.taskId !== undefined) {
      if (!isUuid(action.taskId)) throw taskNotFound();
      taskId = canonicalizeUuid(action.taskId);
      tasks = tasks.filter(({ root }) => root.externalId === taskId);
      if (tasks.length === 0) throw taskNotFound();
    }
    const generatedAt = now().toISOString();
    const candidates = tasks
      .flatMap(({ root, chats }) =>
        chats.map((chat) => ({
          id: chat.externalId,
          sortKey:
            action.sort === 'title'
              ? chatTitle(chat).toLocaleLowerCase()
              : iso(chat.createdAtMs),
          taskId: root.externalId,
          chat,
        })),
      )
      .filter((row) => matchesText(action, row.id, chatTitle(row.chat)));
    const page = pageRows(
      candidates,
      action,
      cursorBinding(host, action),
      generatedAt,
    );
    const states = await source.chatStates(
      host.user.id,
      page.items.map((item) => item.id),
    );
    const observedAt = now().toISOString();
    return jsonResult({
      ...page,
      items: page.items.map(({ chat, taskId: rowTaskId }) => {
        const state = states.get(chat.externalId);
        return {
          projectId: project.externalId,
          taskId: rowTaskId,
          chatId: chat.externalId,
          title: chatTitle(chat),
          createdAt: iso(chat.createdAtMs),
          retentionState: 'retained',
          runtimeState:
            state === 'running'
              ? 'running'
              : state === 'idle'
                ? 'idle'
                : 'unknown',
          runtimeObservedAt: observedAt,
          queuedMessageCount: null,
          ...(chat.modelDefinitionId === null
            ? {}
            : { model: chat.modelDefinitionId }),
          capabilities: {
            canRead: true,
            // Any live chat but the caller itself takes a project send.
            canSend: chat.externalId !== host.scope.chatId,
            // Project chat-completion watchers reach every listed chat
            // but the caller itself (CAN-6310).
            canWatch: chat.externalId !== host.scope.chatId,
            canSteerQueuedMessage: false,
          },
        };
      }),
      projectId: project.externalId,
      ...(taskId === undefined ? {} : { taskId }),
    });
  }

  /**
   * The addressed chat, once its project is the caller's owner's and the
   * chat is a live chat of that task.
   */
  async function readTarget(
    host: WebAgentActionHost,
    action: ProjectReadAction,
  ): Promise<{ projectId: string; taskId: string; chatId: string }> {
    const project = await ownedProject(host, action.projectId);
    const task = projectTask(project, action.taskId);
    return {
      projectId: project.externalId,
      taskId: task.root.externalId,
      chatId: taskChat(task, action.chatId).externalId,
    };
  }

  async function messages(
    host: WebAgentActionHost,
    chatId: string,
    limit?: number,
  ): Promise<ChatMessages> {
    let read: ChatMessages | null;
    try {
      read = await source.messages(host.user.id, chatId, limit);
    } catch {
      throw new AgentPortError(
        'execution_failed',
        'The chat transcript could not be read.',
      );
    }
    if (read === null) throw chatNotFound();
    return read;
  }

  async function turnOutcomes(
    host: WebAgentActionHost,
    chatId: string,
  ): Promise<TurnOutcomes> {
    let read: TurnOutcomes | null;
    try {
      read = await source.turnOutcomes(host.user.id, chatId);
    } catch {
      throw new AgentPortError(
        'execution_failed',
        'The chat transcript could not be read.',
      );
    }
    if (read === null) throw chatNotFound();
    return read;
  }

  async function lastMessage(
    host: WebAgentActionHost,
    action: Extract<
      ProjectReadAction,
      {
        type:
          | 'projects.get_last_user_message'
          | 'projects.get_last_agent_response';
      }
    >,
  ): Promise<AgentJson> {
    const address = await readTarget(host, action);
    const role =
      action.type === 'projects.get_last_user_message' ? 'user' : 'assistant';
    // A reply counts only once its turn completed: a newer streaming,
    // failed or interrupted turn never hides an older completed response.
    // Outcomes are read after the transcript, so a turn that started or
    // failed while it was read is among them, never missing.
    const newest = async (
      list: readonly CloudCoreMessage[],
    ): Promise<VisibleMessage | undefined> => {
      const candidates = visibleMessages(list).filter(
        (message) => message.role === role,
      );
      if (role === 'user') return candidates.at(-1);
      const outcomes = await turnOutcomes(host, address.chatId);
      return candidates.findLast((message) =>
        completedReply(message, outcomes),
      );
    };
    const window = await messages(host, address.chatId, LAST_MESSAGE_WINDOW);
    let message = await newest(window.messages);
    if (
      message === undefined &&
      (window.messages.length >= LAST_MESSAGE_WINDOW || !window.complete)
    ) {
      const whole = await messages(host, address.chatId);
      message = await newest(whole.messages);
      // Null says the chat has none, so a partial history cannot answer it.
      if (message === undefined && !whole.complete)
        throw new AgentPortError(
          'scan_budget_exceeded',
          `Older messages in this chat could not be read, and the readable part has no visible ${role} message.`,
        );
    }
    return jsonResult({
      address,
      message: message === undefined ? null : withoutFullText(message),
      generatedAt: now().toISOString(),
    });
  }

  async function readHistory(
    host: WebAgentActionHost,
    action: ProjectsReadHistoryAction,
  ): Promise<AgentJson> {
    const address = await readTarget(host, action);
    const read = await messages(host, address.chatId);
    const visible = visibleMessages(read.messages);
    const query = action.query?.toLocaleLowerCase();
    const matched = visible.filter(
      (message) =>
        (action.roles === undefined || action.roles.includes(message.role)) &&
        (query === undefined ||
          message.fullText.toLocaleLowerCase().includes(query)),
    );
    const ordered = action.order === 'asc' ? matched : [...matched].reverse();
    const binding = cursorBinding(host, action);
    // A history cursor names the last message it returned, so messages
    // appended since never shift the next page.
    let start = 0;
    if (action.cursor !== undefined) {
      const cursor = decodeCursor(action.cursor);
      const index = ordered.findIndex(
        (message) => message.messageId === cursor.after,
      );
      if (cursor.binding !== binding || index < 0) throw contextChanged();
      start = index + 1;
    }
    const items = ordered.slice(start, start + action.pageSize);
    const last = items.at(-1);
    return jsonResult({
      items: items.map(withoutFullText),
      returned: items.length,
      // Counts are exact only when the whole history was read.
      totalMatches: read.complete ? matched.length : null,
      nextCursor:
        start + items.length < ordered.length && last !== undefined
          ? encodeCursor({ binding, after: last.messageId })
          : null,
      generatedAt: now().toISOString(),
      revision: digest(visible.map((message) => message.messageId)),
      address,
      totalMessages: read.complete ? visible.length : null,
      countsExact: read.complete,
      ...(action.query === undefined ? {} : { query: action.query }),
    });
  }

  return {
    async dispatch(
      action: ProjectAction | BotAction,
      call,
    ): Promise<Omit<AgentActionResponse<string>, 'requestId'>> {
      const host = call.host;
      switch (action.type) {
        case 'projects.list':
          return { ok: true, result: await listProjects(host, action) };
        case 'projects.list_tasks':
          return { ok: true, result: await listTasks(host, action) };
        case 'projects.list_task_chats':
          return { ok: true, result: await listTaskChats(host, action) };
        case 'projects.get_last_user_message':
        case 'projects.get_last_agent_response':
          return { ok: true, result: await lastMessage(host, action) };
        case 'projects.read_history':
          return { ok: true, result: await readHistory(host, action) };
        default:
          throw new AgentPortError(
            'unsupported_action',
            action.type.startsWith('bots.')
              ? 'Bot chats are available only on desktop.'
              : `${action.type} isn't available in cloud chats yet.`,
          );
      }
    },
  };
}

/** A visible message, with its untruncated text for the history search. */
interface VisibleMessage {
  readonly messageId: string;
  readonly turnId?: string;
  readonly role: 'user' | 'assistant';
  readonly timestamp: string;
  readonly text: string;
  readonly truncated: boolean;
  /** The agent that sent a user message for the owner (REG-3118). */
  readonly agentSent?: CloudCoreMessage['agentSent'];
  readonly fullText: string;
}

/**
 * The user and assistant messages with visible text, oldest first. Tool,
 * system and hidden context rows never reach an agent, and each text is
 * capped as desktop caps it.
 */
function visibleMessages(list: readonly CloudCoreMessage[]): VisibleMessage[] {
  return list.flatMap((message): VisibleMessage[] => {
    // Agent-task (subagent) rows are not the chat's own transcript.
    if (message.taskId !== undefined) return [];
    if (message.role !== 'USER' && message.role !== 'ASSISTANT') return [];
    const text = message.text.trim();
    if (text.length === 0) return [];
    const truncated = text.length > PROJECT_READ_MESSAGE_MAX_CHARS;
    return [
      {
        messageId: message.id,
        ...(message.turnId === undefined ? {} : { turnId: message.turnId }),
        role: message.role === 'USER' ? 'user' : 'assistant',
        timestamp: iso(message.createdAtMs),
        text: truncated ? text.slice(0, PROJECT_READ_MESSAGE_MAX_CHARS) : text,
        truncated,
        ...(message.agentSent === undefined
          ? {}
          : { agentSent: message.agentSent }),
        fullText: text,
      },
    ];
  });
}

/**
 * Whether a reply counts as its turn's completed answer: its turn is
 * recorded as completed, or it is older than the recent turns the outcomes
 * cover, which no longer records an outcome for it. A recorded turn that did
 * not complete never counts. A chat without turn records answers with any
 * reply.
 */
function completedReply(
  message: VisibleMessage,
  outcomes: TurnOutcomes,
): boolean {
  if (!outcomes.recorded) return true;
  const inTurns = (ids: TurnIds): boolean =>
    ids.messageIds.has(message.messageId) ||
    (message.turnId !== undefined && ids.turnIds.has(message.turnId));
  if (inTurns(outcomes.completed)) return true;
  return !inTurns(outcomes.unfinished);
}

function withoutFullText(
  message: VisibleMessage,
): Omit<VisibleMessage, 'fullText'> {
  const { fullText: _fullText, ...visible } = message;
  void _fullText;
  return visible;
}
