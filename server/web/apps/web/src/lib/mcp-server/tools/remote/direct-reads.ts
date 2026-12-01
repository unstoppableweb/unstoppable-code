import { randomUUID } from 'node:crypto';
import type { SessionViewModel } from '@canopy/app-core';
import {
  RemoteIpcChannelUnauthorizedError,
  UnsupportedOperationError,
} from '@canopy/ipc-canopy-client';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import {
  worktreeScopedParentLocalId,
  type RemoteControlChatHistoryChunk,
  type RemoteControlChatMessage,
  type RemoteControlEntityEnvelope,
  type RemoteControlFileDirectoryPayload,
  type RemoteControlFileReadPayload,
  type RemoteControlFileRootsPayload,
  type RemoteControlPlanGetPayload,
  type RemoteControlStateSnapshotPayload,
  type RemoteControlTarget,
} from '@canopy/protocol/remote-control/shell';
import { RemoteTransportDisconnectedError } from '@canopy/protocol/remote-control';
import type {
  AgentReadResult,
  AgentTask,
  LiveReadHandle,
  LiveReadInput,
  RemoteControlAgentReadService,
  ReadSource,
  TaskScope,
} from '@/lib/mcp-server/remotes/reads';
import type {
  RemoteControlDirectoryReadResult,
  RemoteControlFilePreviewReadResult,
  RemoteControlFileRootsReadResult,
} from '@/lib/mcp-server/remotes/reads/host-read-results';
import type { RemoteControlPlanReadResult } from '@/lib/mcp-server/remotes/reads/host-read-results';
import { enforceLiveReadRate } from '../../limits/live-reads';
import type { DirectSessionOpenResult } from '../../remotes/direct/call-session';
import {
  HostedChannelRefusedError,
  type HostedToolSession,
} from '../../remotes/direct/hosted-tool-client';
import { toolError, type ToolError } from '../../tool-errors';
import {
  snapshotProjects,
  snapshotTaskEntities,
  snapshotTasks,
  chatParentNamespace,
  chatScope,
} from './projection';

/**
 * Reads for a remote reached directly (CAN-5985). The same projections the
 * Portal reads use run over what the computer returns from a pooled hosted
 * session, so tool outputs, entity identities and pagination are unchanged.
 * Every direct read is live: there is no server-held copy.
 */

const MAX_WAIT_MS = 25_000;
/** At most this many chat messages back a live chat read. */
const MAX_CHAT_MESSAGES = 1_000;
const MAX_HISTORY_PAGES = 10;

type ReadFailure = { readonly ok: false; readonly error: ToolError };

export interface ReadDirectHostOptions {
  /** Total bound across opening the direct session and completing one read. */
  readonly timeoutMs?: number;
  /** Customizes a failed read only; typed open/admission failures stay intact. */
  readonly mapReadFailure?: (error: ToolError) => ToolError;
}

/** Portal-shaped failure for the host read services' callers. */
type HostReadFailure = {
  readonly ok: false;
  readonly status: number;
  readonly error: string;
};

/** Status codes `remoteControlReadFailure` maps for a direct remote. */
export const DIRECT_STATUS = {
  disconnected: 409,
  notFound: 404,
  unsupported: 501,
  hostOutdated: 426,
  failed: 502,
} as const;

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '';
}

/** Maps a failed direct call without echoing the computer's text. */
export function directReadStatus(error: unknown): number {
  if (error instanceof RemoteTransportDisconnectedError) {
    return DIRECT_STATUS.disconnected;
  }
  if (
    error instanceof UnsupportedOperationError ||
    error instanceof HostedChannelRefusedError ||
    error instanceof RemoteIpcChannelUnauthorizedError
  ) {
    return DIRECT_STATUS.unsupported;
  }
  // An older computer whose hosted allowlist lacks the channel.
  if (hasCode(error, 'remote_channel_unavailable')) {
    return DIRECT_STATUS.hostOutdated;
  }
  if (/not found|no such file|enoent/iu.test(errorMessage(error))) {
    return DIRECT_STATUS.notFound;
  }
  return DIRECT_STATUS.failed;
}

/** The typed tool error for a direct read status. */
export function directReadError(status: number): ToolError {
  switch (status) {
    case DIRECT_STATUS.disconnected:
      return toolError('host_offline', 'The computer disconnected.');
    case DIRECT_STATUS.notFound:
      return toolError('not_found', 'The requested item could not be found.');
    case DIRECT_STATUS.unsupported:
      return toolError(
        'capability_missing',
        "This isn't available yet for computers connected directly for agents.",
      );
    case DIRECT_STATUS.hostOutdated:
      return toolError(
        'host_unsupported',
        'This computer needs an app update before agents can do this.',
      );
    default:
      return toolError('unavailable', 'The host did not answer the request.');
  }
}

/**
 * Runs one read on the call's direct session, mapping a refused open or a
 * failed read to its typed tool error without echoing the computer's text.
 */
export async function readDirectHost<T>(
  open: () => Promise<DirectSessionOpenResult>,
  read: (session: HostedToolSession) => Promise<T>,
  options: ReadDirectHostOptions = {},
): Promise<{ ok: true; value: T } | ReadFailure> {
  const deadline =
    options.timeoutMs === undefined
      ? null
      : Date.now() + Math.max(0, options.timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout =
    deadline === null
      ? null
      : new Promise<{ readonly kind: 'timeout' }>((resolve) => {
          timer = setTimeout(
            () => resolve({ kind: 'timeout' }),
            Math.max(0, deadline - Date.now()),
          );
        });

  const awaitUntilDeadline = async <Value>(
    operation: Promise<Value>,
  ): Promise<
    | { readonly kind: 'value'; readonly value: Value }
    | { readonly kind: 'timeout' }
  > => {
    const value = operation.then((resolved) => ({
      kind: 'value' as const,
      value: resolved,
    }));
    return timeout === null ? value : Promise.race([value, timeout]);
  };

  try {
    const opened = await awaitUntilDeadline(Promise.resolve().then(open));
    if (opened.kind === 'timeout') {
      return fail(
        toolError('deadline_exceeded', 'The live read deadline elapsed.'),
      );
    }
    if (!opened.value.ok) return fail(opened.value.error);
    const session = opened.value.session;

    // A late open can win after the deadline callback is queued. Do not start
    // the read once the shared opening+read budget has elapsed.
    if (deadline !== null && Date.now() >= deadline) {
      return fail(
        toolError('deadline_exceeded', 'The live read deadline elapsed.'),
      );
    }

    try {
      const result = await awaitUntilDeadline(
        Promise.resolve().then(() => read(session)),
      );
      return result.kind === 'timeout'
        ? fail(
            toolError('deadline_exceeded', 'The live read deadline elapsed.'),
          )
        : { ok: true, value: result.value };
    } catch (error) {
      const mapped = directReadError(directReadStatus(error));
      return fail(options.mapReadFailure?.(mapped) ?? mapped);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function hostReadFailure(error: unknown): HostReadFailure {
  return {
    ok: false,
    status: directReadStatus(error),
    error: 'The computer could not complete the read.',
  };
}

/**
 * File and plan reads with the Portal read services' result shapes. The
 * combined worktree diff has no direct mapping, so it is not here.
 */
export interface RemoteHostReads {
  /** `timeoutMs` bounds a Portal read; a direct read keeps its own bound. */
  fileRoots(
    request: RemoteControlFileRootsPayload,
    options?: { timeoutMs?: number },
  ): Promise<RemoteControlFileRootsReadResult>;
  directory(
    request: RemoteControlFileDirectoryPayload,
  ): Promise<RemoteControlDirectoryReadResult>;
  filePreview(
    request: RemoteControlFileReadPayload,
  ): Promise<RemoteControlFilePreviewReadResult>;
  plan(
    request: RemoteControlPlanGetPayload,
  ): Promise<RemoteControlPlanReadResult>;
}

export function createDirectHostReads(
  session: HostedToolSession,
): RemoteHostReads {
  const client = session.client;
  return {
    fileRoots: async (request) => {
      try {
        return { ok: true, roots: await client.query('file.roots', request) };
      } catch (error) {
        return hostReadFailure(error);
      }
    },
    directory: async (request) => {
      try {
        return {
          ok: true,
          listing: await client.query('file.directory', request),
        };
      } catch (error) {
        return hostReadFailure(error);
      }
    },
    filePreview: async (request) => {
      try {
        return { ok: true, preview: await client.query('file.read', request) };
      } catch (error) {
        const failure = hostReadFailure(error);
        const message = errorMessage(error);
        return /directory/iu.test(message)
          ? { ...failure, reason: 'directory' }
          : /binary|unsupported|not text/iu.test(message)
            ? { ...failure, reason: 'unsupported_content' }
            : failure;
      }
    },
    plan: async (request) => {
      try {
        return { ok: true, plan: await client.query('plan.get', request) };
      } catch (error) {
        return hostReadFailure(error);
      }
    },
  };
}

/**
 * The session snapshot as the Portal state envelope the live projections
 * read: workspaces, worktrees, worktree chat summaries and standalone chats.
 */
export function directSnapshot(
  state: SessionViewModel,
  scope: LiveReadInput['scope'],
  target: RemoteControlTarget,
  generatedAt: string,
  chat?: { messages: RemoteControlChatMessage[]; truncated: boolean },
): RemoteControlStateSnapshotPayload {
  const entities: RemoteControlEntityEnvelope[] = [];
  for (const workspace of state.workspaces) {
    if (workspace.placeholder !== undefined) continue;
    entities.push({
      entityType: 'workspace',
      localId: workspace.localId,
      payload: workspace,
    });
  }
  for (const worktree of state.worktrees) {
    entities.push({
      entityType: 'worktree',
      localId: worktree.localId,
      parentLocalId: worktree.workspaceLocalId,
      payload: worktree,
    });
  }
  for (const summary of state.chatSummaries) {
    if (
      summary.scope !== 'worktree' ||
      summary.workspaceLocalId === undefined ||
      summary.worktreeLocalId === undefined
    )
      continue;
    entities.push({
      entityType: 'chat_summary',
      localId: summary.localId,
      parentLocalId: worktreeScopedParentLocalId(
        summary.workspaceLocalId,
        summary.worktreeLocalId,
      ),
      payload: summary,
    });
  }
  for (const chat of state.standaloneChats) {
    entities.push({
      entityType: 'standalone_chat',
      localId: chat.localId,
      parentLocalId: chat.projectLocalId,
      payload: chat,
    });
  }
  return {
    scope,
    target,
    entities,
    generatedAt,
    ...(chat
      ? {
          chatMessages: chat.messages,
          ...(chat.truncated ? { chatMessagesTruncated: true } : {}),
        }
      : {}),
  };
}

function liveHandle(
  scope: LiveReadInput['scope'],
  snapshot: RemoteControlStateSnapshotPayload,
): LiveReadHandle {
  return {
    fromCache: false,
    observedAt: snapshot.generatedAt,
    scope,
    snapshot,
    generatedAt: snapshot.generatedAt,
    repliedAt: new Date().toISOString(),
    // Correlates a frozen page with this read; never a Portal command.
    commandId: `direct-read:${randomUUID()}`,
  };
}

function fail(error: ToolError): ReadFailure {
  return { ok: false, error };
}

function liveSource(handle: LiveReadHandle): ReadSource {
  return {
    fromCache: false,
    observedAt: handle.observedAt,
    repliedAt: handle.repliedAt,
  };
}

async function withinDeadline<T>(
  operation: Promise<AgentReadResult<T>>,
  deadline: number,
): Promise<AgentReadResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AgentReadResult<T>>((resolve) => {
    timer = setTimeout(
      () =>
        resolve(
          fail(
            toolError('deadline_exceeded', 'The live read deadline elapsed.'),
          ),
        ),
      Math.max(0, deadline - Date.now()),
    );
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface DirectAgentReadOptions {
  /**
   * Charge explicit `noCache` refreshes to the connection's live-read limit,
   * as Portal does. Direct reads an agent did not force are not charged:
   * there is no cached copy to serve instead.
   */
  readonly chargeRefreshes?: boolean;
}

/**
 * The Portal agent-read service over one direct session. `listProjects`,
 * `getProject`, `listTasks` and `getTask` read the live session snapshot;
 * `refresh` returns the same live state as a correlated handle. Paging older
 * chat history goes through `refresh` (a bounded live transcript), so
 * `getHistory` is not served.
 */
export function createDirectAgentReads(
  open: () => Promise<DirectSessionOpenResult>,
  options: DirectAgentReadOptions = {},
): RemoteControlAgentReadService {
  async function snapshotFor(
    input: Pick<
      LiveReadInput,
      'scope' | 'localWorkspaceId' | 'localWorktreeId' | 'localChatId'
    >,
  ): Promise<AgentReadResult<LiveReadHandle>> {
    const opened = await open();
    if (!opened.ok) return fail(opened.error);
    const client = opened.session.client;
    try {
      switch (input.scope) {
        case 'overview': {
          const state = await client.query('session.snapshot', {});
          return {
            ok: true,
            value: liveHandle(
              input.scope,
              directSnapshot(state, input.scope, {}, new Date().toISOString()),
            ),
          };
        }
        case 'worktree_chat_summaries': {
          const state = await client.query('session.snapshot', {
            includeChatSummaries: true,
          });
          return {
            ok: true,
            value: liveHandle(
              input.scope,
              directSnapshot(state, input.scope, {}, new Date().toISOString()),
            ),
          };
        }
        case 'workspace': {
          const workspaceLocalId = input.localWorkspaceId;
          if (!workspaceLocalId) return unsupportedScope();
          const [scoped, overview] = await Promise.all([
            client.query('session.snapshot', {
              workspaceLocalId,
              includeChatSummaries: true,
            }),
            client.query('session.snapshot', {}),
          ]);
          // A scoped snapshot names no standalone chats; a cowork project's
          // come from the overview.
          const state: SessionViewModel = {
            ...scoped,
            standaloneChats: overview.standaloneChats.filter(
              (chat) => chat.projectLocalId === workspaceLocalId,
            ),
          };
          return {
            ok: true,
            value: liveHandle(
              input.scope,
              directSnapshot(
                state,
                input.scope,
                { workspaceLocalId },
                new Date().toISOString(),
              ),
            ),
          };
        }
        case 'chat': {
          const workspaceLocalId = input.localWorkspaceId;
          const worktreeLocalId = input.localWorktreeId;
          const chatId = input.localChatId;
          if (!workspaceLocalId || !worktreeLocalId || !chatId) {
            return unsupportedScope();
          }
          const scoped = await client.query('session.snapshot', {
            workspaceLocalId,
            worktreeLocalId,
            includeChatSummaries: true,
          });
          const chat = await readChatMessages(opened.session, {
            scope: 'worktree',
            chatId,
            workspaceLocalId,
            worktreeLocalId,
          });
          const state: SessionViewModel = {
            ...scoped,
            chatSummaries: scoped.chatSummaries.filter(
              (summary) => summary.chatId === chatId,
            ),
            standaloneChats: [],
          };
          return {
            ok: true,
            value: liveHandle(
              input.scope,
              directSnapshot(
                state,
                input.scope,
                { workspaceLocalId, worktreeLocalId, chatLocalId: chatId },
                new Date().toISOString(),
                chat,
              ),
            ),
          };
        }
        case 'standalone_chat': {
          const projectLocalId = input.localWorkspaceId;
          const chatId = input.localChatId;
          if (!projectLocalId || !chatId) return unsupportedScope();
          // Targeted, the computer adds the chat's latest turn end from its
          // tabs file, as Portal's `standalone_chat` snapshot does: listings
          // lack it, and without it a failed turn whose session is gone
          // would read as complete. An older computer lists every chat.
          const overview = await client.query('session.snapshot', {
            standaloneChatLocalId: chatId,
          });
          const standalone = overview.standaloneChats.find(
            (chat) =>
              chat.localId === chatId && chat.projectLocalId === projectLocalId,
          );
          const chat =
            standalone === undefined
              ? undefined
              : await readChatMessages(opened.session, {
                  scope: 'standalone',
                  chatId,
                  workspaceLocalId: projectLocalId,
                  worktreeLocalId:
                    standalone.workEntryId ?? COWORK_HOME_WORKTREE_ID,
                });
          const state: SessionViewModel = {
            ...overview,
            workspaces: overview.workspaces.filter(
              (workspace) => workspace.localId === projectLocalId,
            ),
            worktrees: [],
            chatSummaries: [],
            standaloneChats: standalone === undefined ? [] : [standalone],
          };
          return {
            ok: true,
            value: liveHandle(
              input.scope,
              directSnapshot(
                state,
                input.scope,
                { projectLocalId, standaloneChatLocalId: chatId },
                new Date().toISOString(),
                chat,
              ),
            ),
          };
        }
        case 'pr':
        // Hook reads have no reviewed direct channel yet.
        case 'hooks':
          return unsupportedScope();
      }
    } catch (error) {
      return fail(directReadError(directReadStatus(error)));
    }
  }

  /** One worktree's chat summaries: the cheap read a task wait repeats. */
  async function worktreeSummaries(
    workspaceLocalId: string,
    worktreeLocalId: string,
  ): Promise<AgentReadResult<LiveReadHandle>> {
    const opened = await open();
    if (!opened.ok) return fail(opened.error);
    try {
      const state = await opened.session.client.query('session.snapshot', {
        workspaceLocalId,
        worktreeLocalId,
        includeChatSummaries: true,
      });
      return {
        ok: true,
        value: liveHandle(
          'worktree_chat_summaries',
          directSnapshot(
            { ...state, standaloneChats: [] },
            'worktree_chat_summaries',
            { workspaceLocalId, worktreeLocalId },
            new Date().toISOString(),
          ),
        ),
      };
    } catch (error) {
      return fail(directReadError(directReadStatus(error)));
    }
  }

  /**
   * One workspace row, the only part a project read uses: a scoped snapshot
   * without chat summaries or the overview's standalone chats.
   */
  async function workspaceRow(
    workspaceLocalId: string,
  ): Promise<AgentReadResult<LiveReadHandle>> {
    const opened = await open();
    if (!opened.ok) return fail(opened.error);
    try {
      const state = await opened.session.client.query('session.snapshot', {
        workspaceLocalId,
      });
      return {
        ok: true,
        value: liveHandle(
          'workspace',
          directSnapshot(
            { ...state, standaloneChats: [] },
            'workspace',
            { workspaceLocalId },
            new Date().toISOString(),
          ),
        ),
      };
    } catch (error) {
      return fail(directReadError(directReadStatus(error)));
    }
  }

  /**
   * One standalone chat read as `task_get` reads it (`standalone_chat`): its
   * recorded turn end and newest transcript, so a wait reports the same turn,
   * its start and summary, and never an ended turn as complete by default.
   */
  async function standaloneTask(
    localWorkspaceId: string,
    localChatId: string,
  ): Promise<
    AgentReadResult<{ handle: LiveReadHandle; tasks: readonly AgentTask[] }>
  > {
    const read = await snapshotFor({
      scope: 'standalone_chat',
      localWorkspaceId,
      localChatId,
    });
    if (!read.ok) return read;
    return {
      ok: true,
      value: { handle: read.value, tasks: snapshotTasks(read.value) },
    };
  }

  async function listTasksFrom(
    localWorkspaceId: string | undefined,
    scope?: TaskScope,
  ): Promise<
    AgentReadResult<{ handle: LiveReadHandle; tasks: readonly AgentTask[] }>
  > {
    const read =
      scope?.kind === 'worktree' &&
      scope.localWorkspaceId !== null &&
      scope.localWorktreeId !== null
        ? await worktreeSummaries(scope.localWorkspaceId, scope.localWorktreeId)
        : await snapshotFor({ scope: 'worktree_chat_summaries' });
    if (!read.ok) return read;
    const tasks = snapshotTasks(read.value)
      .filter(
        (task) =>
          localWorkspaceId === undefined ||
          task.localWorkspaceId === localWorkspaceId,
      )
      .sort((left, right) => left.localChatId.localeCompare(right.localChatId));
    return { ok: true, value: { handle: read.value, tasks } };
  }

  return {
    async listProjects() {
      const read = await snapshotFor({ scope: 'overview' });
      if (!read.ok) return read;
      return {
        ok: true,
        value: {
          ...liveSource(read.value),
          projects: snapshotProjects(read.value),
        },
      };
    },
    async getProject(input) {
      if (!input.localWorkspaceId) return unsupportedScope();
      const read = await workspaceRow(input.localWorkspaceId);
      if (!read.ok) return read;
      const project =
        snapshotProjects(read.value).find(
          (candidate) => candidate.localWorkspaceId === input.localWorkspaceId,
        ) ?? null;
      return { ok: true, value: { ...liveSource(read.value), project } };
    },
    async listTasks(input) {
      const read = await listTasksFrom(input.localWorkspaceId);
      if (!read.ok) return read;
      // Tasks are worktrees and Work Entries; their chats are `tasks`.
      const taskEntities = snapshotTaskEntities(read.value.handle).filter(
        (task) =>
          input.localWorkspaceId === undefined ||
          task.localWorkspaceId === input.localWorkspaceId,
      );
      return {
        ok: true,
        value: {
          ...liveSource(read.value.handle),
          tasks: read.value.tasks,
          taskEntities,
        },
      };
    },
    async getTask(input) {
      const scope = input.scope;
      const read =
        scope?.kind === 'standalone' && scope.localWorkspaceId !== null
          ? await standaloneTask(scope.localWorkspaceId, input.localChatId)
          : await listTasksFrom(undefined, scope);
      if (!read.ok) return read;
      const matches = read.value.tasks.filter(
        (task) =>
          task.localChatId === input.localChatId &&
          (scope === undefined ||
            chatParentNamespace(task) ===
              chatParentNamespace(chatScope(scope))),
      );
      if (matches.length > 1) {
        return fail(
          toolError(
            'invalid_argument',
            'The chat id is ambiguous in this session.',
          ),
        );
      }
      return {
        ok: true,
        value: { ...liveSource(read.value.handle), task: matches[0] ?? null },
      };
    },
    getHistory() {
      return Promise.resolve(
        fail(
          toolError(
            'capability_missing',
            'Older task messages are not available from this history snapshot.',
          ),
        ),
      );
    },
    async refresh(input) {
      const startedAt = Date.now();
      const deadline = Math.min(
        input.deadline.getTime(),
        startedAt + MAX_WAIT_MS,
      );
      if (!Number.isFinite(deadline) || deadline <= startedAt) {
        return fail(
          toolError('deadline_exceeded', 'The live read deadline elapsed.'),
        );
      }
      return withinDeadline(
        (async (): Promise<AgentReadResult<LiveReadHandle>> => {
          if (options.chargeRefreshes === true) {
            const admitted = await enforceLiveReadRate({
              agentConnectionId: input.agentConnectionId,
              ...(input.liveReadsPerMinute === undefined
                ? {}
                : { liveReadsPerMinute: input.liveReadsPerMinute }),
            });
            if (!admitted.ok) return admitted;
          }
          return snapshotFor(input);
        })(),
        deadline,
      );
    },
  };
}

function unsupportedScope(): ReadFailure {
  return fail(
    toolError(
      'capability_missing',
      'This state scope or target is unsupported.',
    ),
  );
}

/**
 * A chat's newest persisted messages, oldest first, up to a bound. Truncated
 * when older history remains.
 */
async function readChatMessages(
  session: HostedToolSession,
  request: {
    scope: 'worktree' | 'standalone';
    chatId: string;
    workspaceLocalId: string;
    worktreeLocalId: string;
  },
): Promise<{ messages: RemoteControlChatMessage[]; truncated: boolean }> {
  let before: string | null = null;
  let messages: RemoteControlChatMessage[] = [];
  for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
    const chunk: RemoteControlChatHistoryChunk = await session.client.query(
      'chat.history',
      { ...request, before },
    );
    const seen = new Set(messages.map((message) => message.messageId));
    messages = [
      ...chunk.messages.filter((message) => !seen.has(message.messageId)),
      ...messages,
    ];
    before = chunk.nextCursor;
    if (before === null || messages.length >= MAX_CHAT_MESSAGES) break;
  }
  const truncated = before !== null || messages.length > MAX_CHAT_MESSAGES;
  return { messages: messages.slice(-MAX_CHAT_MESSAGES), truncated };
}
