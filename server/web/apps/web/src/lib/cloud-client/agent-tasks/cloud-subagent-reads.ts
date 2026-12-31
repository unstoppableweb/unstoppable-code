import { z } from 'zod';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { preferredMessage } from './transcript-message-precedence';
import {
  listAgentTasksOverWebCore,
  listSubagentRootsOverWebCore,
  readAgentTaskTranscriptOverWebCore,
  type AgentTaskListFilters,
} from './web-core-agent-tasks';
import {
  coreSessionEventTaskError,
  coreSessionEventTaskMessage,
  coreSessionEventToolActivity,
  parseCloudAgentTaskDto,
  parseCoreAgentTask,
  parseCoreMessage,
  parseCoreSessionEvents,
  type CloudAgentTask,
  type CloudAgentTaskError,
  type CloudCoreMessage,
  type CloudCoreToolActivity,
} from '@/lib/cloud/core-wire';

export interface CloudSubagentRootRow {
  readonly chatId: string;
  readonly title: string | null;
  readonly closed: boolean;
  readonly subagentTotal: number;
  readonly subagentLive: number;
  readonly backgroundLive: number;
  readonly lastActivityAtMs?: number;
}

export type CloudRead<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'unavailable' };

const rootsSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(false) }),
  z.object({
    available: z.literal(true),
    roots: z.array(
      z.object({
        chatId: z.string().min(1),
        title: z.string().nullable(),
        closed: z.boolean(),
        subagentTotal: z.number().int().nonnegative(),
        subagentLive: z.number().int().nonnegative(),
        backgroundLive: z.number().int().nonnegative(),
        lastActivityAt: z.string().nullable(),
      }),
    ),
  }),
]);

const taskPageSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(false) }),
  z.object({
    available: z.literal(true),
    tasks: z.array(z.unknown()),
    nextCursor: z.string().min(1).nullable(),
  }),
]);

const transcriptSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(false) }),
  z.object({
    available: z.literal(true),
    messages: z.array(z.unknown()),
    events: z.array(z.unknown()),
    before: z.string().min(1).nullable(),
  }),
]);

export class CloudSubagentReadError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Cloud subagent read failed with status ${status}`);
    this.name = 'CloudSubagentReadError';
    this.status = status;
  }
}

async function readJson(
  path: string,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const response = await fetchBackendUrl(path, {
    method: 'GET',
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) throw new CloudSubagentReadError(response.status);
  const body: unknown = await response.json();
  return body;
}

const readFailure = (status: number): Error =>
  new CloudSubagentReadError(status);

export async function readCloudSubagentRoots(
  worktreeExternalId: string,
  signal?: AbortSignal,
  webCore?: WebCoreConnection | null,
): Promise<CloudRead<readonly CloudSubagentRootRow[]>> {
  const parsed = rootsSchema.safeParse(
    webCore
      ? await listSubagentRootsOverWebCore(
          webCore,
          worktreeExternalId,
          readFailure,
          signal,
        )
      : await readJson(
          `/cloud/worktrees/${encodeURIComponent(worktreeExternalId)}/subagent-roots`,
          signal,
        ),
  );
  if (!parsed.success || !parsed.data.available) return { kind: 'unavailable' };
  return {
    kind: 'ok',
    value: parsed.data.roots.map((root) => {
      const lastActivityAtMs =
        root.lastActivityAt === null ? NaN : Date.parse(root.lastActivityAt);
      return {
        chatId: root.chatId,
        title: root.title,
        closed: root.closed,
        subagentTotal: root.subagentTotal,
        subagentLive: root.subagentLive,
        backgroundLive: root.backgroundLive,
        ...(Number.isFinite(lastActivityAtMs) ? { lastActivityAtMs } : {}),
      };
    }),
  };
}

const TASK_LIST_PAGES_MAX = 20;

function parsedTasks(
  raw: readonly unknown[],
  overWebCore: boolean,
): CloudAgentTask[] {
  return raw.flatMap((candidate) => {
    if (overWebCore) {
      const task = parseCloudAgentTaskDto(candidate);
      return task === undefined ? [] : [task];
    }
    const parsed = parseCoreAgentTask(candidate);
    return parsed.ok ? [parsed.value] : [];
  });
}

async function readChatTaskPages(
  chatExternalId: string,
  filters: AgentTaskListFilters,
  maxPages: number,
  signal: AbortSignal | undefined,
  webCore: WebCoreConnection | null | undefined,
): Promise<
  CloudRead<{
    readonly tasks: readonly CloudAgentTask[];
    readonly complete: boolean;
  }>
> {
  const tasks: CloudAgentTask[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams();
    if (filters.kind !== undefined) params.set('kind', filters.kind);
    if (filters.status !== undefined) params.set('status', filters.status);
    for (const taskId of filters.taskIds ?? []) params.append('taskId', taskId);
    if (cursor !== null) params.set('cursor', cursor);
    const parsed = taskPageSchema.safeParse(
      webCore
        ? await listAgentTasksOverWebCore(
            webCore,
            chatExternalId,
            filters,
            cursor,
            readFailure,
            signal,
          )
        : await readJson(
            `/cloud/chats/${encodeURIComponent(chatExternalId)}/agent-tasks?${params.toString()}`,
            signal,
          ),
    );
    if (!parsed.success || !parsed.data.available)
      return { kind: 'unavailable' };
    tasks.push(...parsedTasks(parsed.data.tasks, Boolean(webCore)));
    cursor = parsed.data.nextCursor;
    if (cursor === null)
      return { kind: 'ok', value: { tasks, complete: true } };
  }
  return { kind: 'ok', value: { tasks, complete: false } };
}

export function readCloudChatSubagentTasks(
  chatExternalId: string,
  signal?: AbortSignal,
  webCore?: WebCoreConnection | null,
): Promise<
  CloudRead<{
    readonly tasks: readonly CloudAgentTask[];
    readonly complete: boolean;
  }>
> {
  return readChatTaskPages(
    chatExternalId,
    { kind: 'subagent' },
    TASK_LIST_PAGES_MAX,
    signal,
    webCore,
  );
}

export const CLOUD_TASK_READ_IDS_MAX = 100;
const RECONCILE_PAGES_MAX = 4;

export async function readCloudChatAgentTasks(
  chatExternalId: string,
  query: {
    readonly status: 'live' | 'all';
    readonly taskIds?: readonly string[];
  },
  signal?: AbortSignal,
  webCore?: WebCoreConnection | null,
): Promise<CloudRead<readonly CloudAgentTask[]>> {
  const read = await readChatTaskPages(
    chatExternalId,
    query,
    RECONCILE_PAGES_MAX,
    signal,
    webCore,
  );
  return read.kind === 'ok'
    ? { kind: 'ok', value: read.value.tasks }
    : { kind: 'unavailable' };
}

export interface CloudTaskTranscriptPage {
  readonly messages: readonly CloudCoreMessage[];
  readonly toolActivity: readonly {
    readonly seq: string;
    readonly activity: CloudCoreToolActivity;
  }[];
  readonly taskErrors: readonly {
    readonly seq: string;
    readonly error: CloudAgentTaskError;
  }[];
  readonly messageRowIds: readonly string[];
  readonly eventSeqs: readonly string[];
  readonly before: string | null;
}

export function transcriptPageFromWire(input: {
  readonly messages: readonly unknown[];
  readonly events: readonly unknown[];
}): Omit<CloudTaskTranscriptPage, 'before'> {
  const messages = input.messages.flatMap((candidate) => {
    const message = parseCoreMessage(candidate);
    return message.ok ? [message.value] : [];
  });
  const parsed = parseCoreSessionEvents(input.events);
  const events = parsed.ok ? parsed.value.events : [];
  const byId = new Map<string, CloudCoreMessage>();
  for (const message of messages)
    byId.set(message.id, preferredMessage(byId.get(message.id), message));
  for (const event of events) {
    const message = coreSessionEventTaskMessage(event);
    if (message !== undefined)
      byId.set(message.id, preferredMessage(byId.get(message.id), message));
  }
  return {
    messages: [...byId.values()],
    messageRowIds: messages.map((message) => message.id),
    eventSeqs: events.map((event) => event.seq),
    toolActivity: events.flatMap((event) => {
      const activity = coreSessionEventToolActivity(event);
      return activity === undefined ? [] : [{ seq: event.seq, activity }];
    }),
    taskErrors: events.flatMap((event) => {
      const error = coreSessionEventTaskError(event);
      return error === undefined ? [] : [{ seq: event.seq, error }];
    }),
  };
}

export async function readCloudTaskTranscriptPage(
  chatExternalId: string,
  taskId: string,
  before: string | null,
  signal?: AbortSignal,
  webCore?: WebCoreConnection | null,
): Promise<CloudRead<CloudTaskTranscriptPage>> {
  const params = new URLSearchParams();
  if (before !== null) params.set('before', before);
  const query = params.size > 0 ? `?${params.toString()}` : '';
  const parsed = transcriptSchema.safeParse(
    webCore
      ? await readAgentTaskTranscriptOverWebCore(
          webCore,
          chatExternalId,
          taskId,
          before,
          readFailure,
          signal,
        )
      : await readJson(
          `/cloud/chats/${encodeURIComponent(chatExternalId)}/agent-tasks/${encodeURIComponent(taskId)}/transcript${query}`,
          signal,
        ),
  );
  if (!parsed.success || !parsed.data.available) return { kind: 'unavailable' };
  return {
    kind: 'ok',
    value: {
      ...transcriptPageFromWire(parsed.data),
      before: parsed.data.before,
    },
  };
}
