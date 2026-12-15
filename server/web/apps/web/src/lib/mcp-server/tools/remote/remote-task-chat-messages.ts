import { z } from 'zod';
import {
  taskChatMessageSchema,
  type TaskChatMessage,
} from '@canopy/protocol/portable-tasks';
import type {
  AgentMessage,
  AgentTask,
  HistoryPage,
  LiveReadHandle,
  RemoteControlAgentReadService,
} from '@/lib/mcp-server/remotes/reads';
import { remoteAgentReads } from './target';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatMessagesInput,
  HostTaskChatMessagesResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { connectedOrganizationError } from './connected-organization';
import { refreshConnectedChat } from './connected-loaders';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import {
  toolError,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  chatChildNamespace,
  chatScope,
  loadConnectedChat,
  projectRemoteMessages,
  remoteNotFound,
  remoteReadMetadata,
  selectedRemoteProjectIds,
  snapshotMessages,
  type RemoteReadMetadata,
} from './projection';

const HISTORY_READ_LIMIT = 100;
const MAX_CURSOR_ITEMS = 10_000;
const CURSOR_SENTINEL = '00000000-0000-4000-8000-000000000000';
const cursorMetadataSchema = z.strictObject({
  source: z.enum(['cached', 'live']),
  observationKind: z.enum(['server_held', 'desktop_rebuilt']),
  observedAt: z.iso.datetime().nullable(),
  repliedAt: z.iso.datetime().nullable(),
});

const cursorPayloadSchema = z
  .discriminatedUnion('source', [
    z.strictObject({
      source: z.literal('live'),
      items: z.array(taskChatMessageSchema).max(MAX_CURSOR_ITEMS),
      metadata: cursorMetadataSchema,
      commandId: z.string().min(1).max(128),
      snapshotTruncated: z.boolean(),
      offset: z.number().int().min(0),
    }),
    z.strictObject({
      source: z.literal('cached'),
      items: z.array(taskChatMessageSchema).max(MAX_CURSOR_ITEMS),
      metadata: cursorMetadataSchema,
      headMessageId: z.string().nullable(),
      nextBeforeSequence: z.number().int().positive().nullable(),
      offset: z.number().int().min(0),
    }),
  ])
  .superRefine((payload, context) => {
    if (
      payload.metadata.source !== payload.source ||
      (payload.source === 'live' &&
        (payload.metadata.observationKind !== 'desktop_rebuilt' ||
          payload.metadata.observedAt === null ||
          payload.metadata.repliedAt === null)) ||
      (payload.source === 'cached' &&
        (payload.metadata.observationKind !== 'server_held' ||
          payload.metadata.repliedAt !== null))
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Cursor source and snapshot do not match.',
      });
    }
  });

type CursorPayload = z.infer<typeof cursorPayloadSchema>;
type CursorBinding = {
  host: HostTaskChatMessagesInput['host'];
  remoteId: string;
  remoteIdentityId: number;
  remoteSessionId: number;
  taskId: string;
  chatId: string;
  chatNamespace: string;
  selectedProjectIds: string[] | null;
  policy: ServerAuthorizedToolContext['policy'];
};
type HostTaskMessage = HostTaskChatMessagesResult['items'][number];

function cursorBinding(
  input: HostTaskChatMessagesInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  task: AgentTask,
): CursorBinding {
  const selectedProjectIds = selectedRemoteProjectIds(context, remote);
  return {
    host: input.host,
    remoteId: remote.remoteId,
    remoteIdentityId: remote.identityId,
    remoteSessionId: remote.sessionId,
    taskId: input.taskId,
    chatId: input.chatId,
    chatNamespace: chatChildNamespace(task),
    selectedProjectIds:
      selectedProjectIds === null ? null : [...selectedProjectIds].sort(),
    policy: context.policy,
  };
}

function invalidCursor(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

function historyHasContinuation(page: HistoryPage): boolean {
  return page.hasMore && page.nextBeforeSequence !== null;
}

function historyContinuationError(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'capability_missing',
      'Older messages are not available in this history snapshot.',
    ),
  };
}

function liveSnapshotBoundaryError(direct: boolean): {
  ok: false;
  error: ToolError;
} {
  return {
    ok: false,
    error: toolError(
      'capability_missing',
      direct
        ? // A direct read is always live; there is no cached history to page.
          "This live read holds only recent messages. Older messages aren't available from this computer."
        : 'This live snapshot holds only recent messages. To page older history, read again without noCache.',
    ),
  };
}

function cursorWithNoCacheError(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'Omit noCache when you pass a cursor. A cursor already reads its saved snapshot.',
    ),
  };
}

function historyReadError(error: ToolError): { ok: false; error: ToolError } {
  return error.code === 'not_found' ? remoteNotFound() : { ok: false, error };
}

function hostedMessages(
  items: readonly TaskChatMessage[],
  host: HostTaskChatMessagesInput['host'],
): HostTaskMessage[] {
  return items.map((item) => ({ ...item, host }));
}

function pageFits(
  items: readonly TaskChatMessage[],
  host: HostTaskChatMessagesInput['host'],
  metadata: RemoteReadMetadata,
): boolean {
  const output = {
    host,
    items: hostedMessages(items, host),
    nextCursor: CURSOR_SENTINEL,
    ...projectContentMetadata(metadata),
  };
  return !toolSuccessResult(output, `Loaded ${items.length} chat messages.`)
    .isError;
}

function selectPage(
  items: readonly TaskChatMessage[],
  offset: number,
  limit: number,
  host: HostTaskChatMessagesInput['host'],
  metadata: RemoteReadMetadata,
): TaskChatMessage[] {
  const start = Math.max(0, offset - Math.min(limit, 100));
  let page = items.slice(start, offset);
  while (page.length > 0 && !pageFits(page, host, metadata)) {
    page = page.slice(1);
  }
  return page;
}

function publicPage(
  items: readonly TaskChatMessage[],
  offset: number,
  limit: number,
  host: HostTaskChatMessagesInput['host'],
  metadata: RemoteReadMetadata,
): TaskChatMessage[] | null {
  const page = selectPage(items, offset, limit, host, metadata);
  return page.length === 0 && offset > Math.max(0, offset - limit)
    ? null
    : page;
}

function pageHasMore(
  page: readonly TaskChatMessage[],
  offset: number,
  hasMoreSource: boolean,
): boolean {
  return offset - page.length > 0 || hasMoreSource;
}

function response(
  items: readonly TaskChatMessage[],
  nextCursor: string | null,
  metadata: RemoteReadMetadata,
  host: HostTaskChatMessagesInput['host'],
): ToolServiceOutcome<HostTaskChatMessagesResult> {
  return {
    ok: true,
    output: {
      host,
      items: hostedMessages(items, host),
      nextCursor,
      ...projectContentMetadata(metadata),
    },
    text: `Loaded ${items.length} chat messages.`,
  };
}

function liveCursorPayload(
  handle: LiveReadHandle,
  items: TaskChatMessage[],
  metadata: RemoteReadMetadata,
  offset: number,
): Extract<CursorPayload, { source: 'live' }> {
  return {
    source: 'live',
    items,
    metadata,
    commandId: handle.commandId,
    snapshotTruncated: handle.snapshot.chatMessagesTruncated === true,
    offset,
  };
}

async function makeCursor(
  context: ServerAuthorizedToolContext,
  binding: CursorBinding,
  payload: CursorPayload,
): Promise<string> {
  return createToolCursor(context, {
    toolName: 'task_chat_messages',
    binding,
    payload,
  });
}

async function liveMessagesPage(
  context: ServerAuthorizedToolContext,
  input: HostTaskChatMessagesInput,
  binding: CursorBinding,
  payload: Extract<CursorPayload, { source: 'live' }>,
  direct: boolean,
  initial = false,
): Promise<ToolServiceOutcome<HostTaskChatMessagesResult>> {
  if (payload.offset > payload.items.length) return invalidCursor();
  if (!initial && payload.offset === 0) {
    return payload.snapshotTruncated
      ? liveSnapshotBoundaryError(direct)
      : invalidCursor();
  }
  const page = publicPage(
    payload.items,
    payload.offset,
    input.limit,
    input.host,
    payload.metadata,
  );
  if (page === null) {
    return {
      ok: false,
      error: toolError(
        'resource_exhausted',
        'A chat message is too large to return in one result.',
      ),
    };
  }
  const nextOffset = payload.offset - page.length;
  const nextCursor = pageHasMore(
    page,
    payload.offset,
    payload.snapshotTruncated,
  )
    ? await makeCursor(context, binding, { ...payload, offset: nextOffset })
    : null;
  return response(page, nextCursor, payload.metadata, input.host);
}

async function writeCachedPage(
  context: ServerAuthorizedToolContext,
  input: HostTaskChatMessagesInput,
  binding: CursorBinding,
  payload: Extract<CursorPayload, { source: 'cached' }>,
): Promise<ToolServiceOutcome<HostTaskChatMessagesResult>> {
  if (payload.offset > payload.items.length) return invalidCursor();
  const page = publicPage(
    payload.items,
    payload.offset,
    input.limit,
    input.host,
    payload.metadata,
  );
  if (page === null) {
    return {
      ok: false,
      error: toolError(
        'resource_exhausted',
        'A chat message is too large to return in one result.',
      ),
    };
  }
  const nextOffset = payload.offset - page.length;
  const nextCursor = pageHasMore(
    page,
    payload.offset,
    payload.nextBeforeSequence !== null,
  )
    ? await makeCursor(context, binding, { ...payload, offset: nextOffset })
    : null;
  return response(page, nextCursor, payload.metadata, input.host);
}

async function cachedHistoryPage(
  context: ServerAuthorizedToolContext,
  service: RemoteControlAgentReadService,
  remote: ResolvedRemote,
  input: HostTaskChatMessagesInput,
  binding: CursorBinding,
  payload: Extract<CursorPayload, { source: 'cached' }>,
  task: AgentTask,
): Promise<ToolServiceOutcome<HostTaskChatMessagesResult>> {
  let current = payload;
  if (current.offset > current.items.length) return invalidCursor();
  if (current.offset === 0) {
    if (current.nextBeforeSequence === null) return invalidCursor();
    const older = await service.getHistory({
      sessionId: remote.sessionId,
      localChatId: task.localChatId,
      scope: chatScope(task),
      beforeSequence: current.nextBeforeSequence,
      limit: HISTORY_READ_LIMIT,
    });
    if (!older.ok) return historyReadError(older.error);
    if (older.value.hasMore && older.value.nextBeforeSequence === null) {
      return historyContinuationError();
    }
    const olderItems = await projectRemoteMessages(
      context,
      remote,
      task,
      chronological(older.value.messages),
    );
    current = {
      ...current,
      items: olderItems,
      metadata: remoteReadMetadata(older.value),
      nextBeforeSequence: historyHasContinuation(older.value)
        ? older.value.nextBeforeSequence
        : null,
      offset: olderItems.length,
    };
  }
  return writeCachedPage(context, input, binding, current);
}

function chronological(messages: readonly AgentMessage[]): AgentMessage[] {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((left, right) => {
      const leftTime =
        left.message.createdAt === null
          ? Number.NaN
          : Date.parse(left.message.createdAt);
      const rightTime =
        right.message.createdAt === null
          ? Number.NaN
          : Date.parse(right.message.createdAt);
      const leftHasTime = Number.isFinite(leftTime);
      const rightHasTime = Number.isFinite(rightTime);
      if (leftHasTime && rightHasTime && leftTime !== rightTime) {
        return leftTime - rightTime;
      }
      if (leftHasTime !== rightHasTime) return leftHasTime ? -1 : 1;
      return left.index - right.index;
    })
    .map(({ message }) => message);
}

async function initialCachedHistoryPage(
  context: ServerAuthorizedToolContext,
  service: RemoteControlAgentReadService,
  remote: ResolvedRemote,
  input: HostTaskChatMessagesInput,
  binding: CursorBinding,
  task: AgentTask,
): Promise<ToolServiceOutcome<HostTaskChatMessagesResult> | null> {
  const history = await service.getHistory({
    sessionId: remote.sessionId,
    localChatId: task.localChatId,
    scope: chatScope(task),
    limit: HISTORY_READ_LIMIT,
  });
  if (!history.ok) return historyReadError(history.error);
  if (history.value.hasMore && history.value.nextBeforeSequence === null) {
    return historyContinuationError();
  }
  // The host may never have sent this chat's history; read it live instead.
  if (history.value.messages.length === 0 && !history.value.hasMore) {
    return null;
  }
  const metadata = remoteReadMetadata(history.value);
  const orderedMessages = chronological(history.value.messages);
  const rows = await projectRemoteMessages(
    context,
    remote,
    task,
    orderedMessages,
  );
  const payload: Extract<CursorPayload, { source: 'cached' }> = {
    source: 'cached',
    items: rows,
    metadata,
    headMessageId:
      orderedMessages[orderedMessages.length - 1]?.localMessageId ?? null,
    nextBeforeSequence: historyHasContinuation(history.value)
      ? history.value.nextBeforeSequence
      : null,
    offset: rows.length,
  };
  return writeCachedPage(context, input, binding, payload);
}

async function runChatMessages(
  input: HostTaskChatMessagesInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskChatMessagesResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  try {
    const service = remoteAgentReads(remote, {
      chargeRefreshes: input.noCache === true,
    });
    // A direct remote has no server-held history: its first page is a live
    // transcript read, paged by cursor without contacting it again.
    const liveRead = true;
    const loaded = await loadConnectedChat(
      context,
      remote,
      service,
      input.taskId,
      input.chatId,
      input.cursor === undefined && liveRead,
      new Date(Date.now() + 25_000),
    );
    if (!loaded.ok) return loaded;
    if (
      loaded.value.task.taskId !== input.taskId ||
      loaded.value.chat.chatId !== input.chatId
    ) {
      return remoteNotFound();
    }
    const binding = cursorBinding(input, context, remote, loaded.value.local);

    if (input.cursor !== undefined) {
      const parsed = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: 'task_chat_messages',
          cursor: input.cursor,
          binding,
        }),
      );
      if (!parsed.success) return invalidCursor();
      if (input.noCache) return cursorWithNoCacheError();
      if (parsed.data.source === 'cached') {
        return await cachedHistoryPage(
          context,
          service,
          remote,
          input,
          binding,
          parsed.data,
          loaded.value.local,
        );
      }
      return await liveMessagesPage(context, input, binding, parsed.data, true);
    }

    let live = loaded.value;
    if (!liveRead) {
      const cached = await initialCachedHistoryPage(
        context,
        service,
        remote,
        input,
        binding,
        loaded.value.local,
      );
      if (cached !== null) return cached;
      const refreshed = await refreshConnectedChat(
        context,
        remote,
        service,
        loaded.value,
        input.chatId,
        new Date(Date.now() + 25_000),
      );
      if (!refreshed.ok) return refreshed;
      live = refreshed.value;
    }
    const handle = live.handle;
    if (handle === null) {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'A live chat snapshot is unavailable.',
        ),
      };
    }
    const metadata = remoteReadMetadata(handle);
    const items = await projectRemoteMessages(
      context,
      remote,
      live.local,
      chronological(snapshotMessages(handle, live.local.localChatId)),
    );
    return await liveMessagesPage(
      context,
      input,
      binding,
      liveCursorPayload(handle, items, metadata, items.length),
      true,
      true,
    );
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Chat messages could not be loaded.'),
    };
  }
}

export const connectedTaskChatMessagesRoute: ConnectedHostRoute<
  HostTaskChatMessagesInput,
  HostTaskChatMessagesResult
> = {
  connected: runChatMessages,
};
