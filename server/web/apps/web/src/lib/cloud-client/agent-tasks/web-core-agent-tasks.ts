import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

export type WebCoreAgentTaskFailure = (
  status: number,
  error: CanopyErrorPayload,
) => Error;

const STATUS_BY_KIND: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  unauthenticated: 401,
  permission_denied: 403,
  not_found: 404,
  capability_unavailable: 404,
  conflict: 409,
  failed_precondition: 409,
  resource_exhausted: 429,
  unavailable: 503,
  deadline_exceeded: 504,
};

type Reply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: CanopyErrorPayload };

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

async function request(
  connection: WebCoreConnection,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Reply> {
  const reply = connection.invoker.request(method, params);
  return signal === undefined ? reply : Promise.race([reply, aborted(signal)]);
}

async function call(
  connection: WebCoreConnection,
  method: string,
  params: Record<string, unknown>,
  fail: WebCoreAgentTaskFailure,
): Promise<unknown> {
  const reply = await request(connection, method, params, undefined);
  if (!reply.ok)
    throw fail(STATUS_BY_KIND[reply.error.kind] ?? 500, reply.error);
  return reply.value;
}

async function read(
  connection: WebCoreConnection,
  method: string,
  params: Record<string, unknown>,
  fail: WebCoreAgentTaskFailure,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const reply = await request(connection, method, params, signal);
  if (reply.ok)
    return typeof reply.value === 'object' && reply.value !== null
      ? { ...reply.value, available: true }
      : reply.value;
  if (reply.error.kind === 'capability_unavailable')
    return { available: false };
  throw fail(STATUS_BY_KIND[reply.error.kind] ?? 500, reply.error);
}

export interface AgentTaskListFilters {
  readonly kind?: 'subagent';
  readonly status?: 'live' | 'all';
  readonly taskIds?: readonly string[];
}

export function listAgentTasksOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  filters: AgentTaskListFilters,
  cursor: string | null,
  fail: WebCoreAgentTaskFailure,
  signal?: AbortSignal,
): Promise<unknown> {
  return read(
    connection,
    'core.chat.agentTask.list',
    { chatId, ...filters, ...(cursor === null ? {} : { cursor }) },
    fail,
    signal,
  );
}

export function readAgentTaskTranscriptOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  taskId: string,
  before: string | null,
  fail: WebCoreAgentTaskFailure,
  signal?: AbortSignal,
): Promise<unknown> {
  return read(
    connection,
    'core.chat.agentTask.transcript.page',
    { chatId, taskId, ...(before === null ? {} : { before }) },
    fail,
    signal,
  );
}

export function listSubagentRootsOverWebCore(
  connection: WebCoreConnection,
  worktreeId: string,
  fail: WebCoreAgentTaskFailure,
  signal?: AbortSignal,
): Promise<unknown> {
  return read(
    connection,
    'core.chat.agentTask.roots.list',
    { worktreeId },
    fail,
    signal,
  );
}

export async function readAgentTaskControlsOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  fail: WebCoreAgentTaskFailure,
): Promise<unknown> {
  const work = await call(
    connection,
    'core.chat.agentWork.get',
    { chatId },
    fail,
  );
  return typeof work === 'object' && work !== null && 'controls' in work
    ? work.controls
    : undefined;
}

export function stopAgentTasksOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  taskId: string | undefined,
  fail: WebCoreAgentTaskFailure,
): Promise<unknown> {
  return call(
    connection,
    'core.chat.agentTask.stop',
    { chatId, ...(taskId === undefined ? {} : { taskId }) },
    fail,
  );
}

export function extendBackgroundWorkOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  idempotencyKey: string,
  fail: WebCoreAgentTaskFailure,
): Promise<unknown> {
  return call(
    connection,
    'core.chat.backgroundWork.extend',
    { chatId, _meta: { idempotencyKey } },
    fail,
  );
}

export async function resumeWakesOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  fail: WebCoreAgentTaskFailure,
): Promise<void> {
  await call(connection, 'core.chat.wake.resume', { chatId }, fail);
}
