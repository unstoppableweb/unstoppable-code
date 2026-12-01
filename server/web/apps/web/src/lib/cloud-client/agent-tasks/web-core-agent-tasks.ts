// ---------------------------------------------------------------------------
// A cloud chat's agent tasks, background work and wakes over the web core
// (CAN-6107).
//
// With `canopy-web-core-client` on, the browser reads and commands them
// through `core.chat.agentTask.*`, `agentWork.get`, `backgroundWork.extend`
// and `wake.resume` on its connection instead of their `/api/cloud` routes.
// Each call answers its route's body: a read's `capability_unavailable` is
// the route's `{ available: false }`, and any other refusal reaches the
// caller as the status its route would have answered, so every caller's
// error handling still reads it. Offline, a call fails `unavailable` (503);
// there is no route fallback.
// ---------------------------------------------------------------------------

import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

/** Builds the caller's own error from the route's status and the refusal. */
export type WebCoreAgentTaskFailure = (
  status: number,
  error: CanopyErrorPayload,
) => Error;

const STATUS_BY_KIND: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  unauthenticated: 401,
  permission_denied: 403,
  not_found: 404,
  // The command routes answer 404 where agent tasks are off.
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

/** Rejects once `signal` aborts; the invoker itself takes no signal. */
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

/** A read's answer as its route's `{ available, ... }` body. */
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

/** One page of a chat's tasks, as the task list route answers it. */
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

/** One transcript page of a task, as the transcript route answers it. */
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

/** A sidebar row's Subagents roots, as the roots route answers them. */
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

/** The chat's stop controls, as the controls route answers them. */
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

/** Stops one task, or every live background task without `taskId`. */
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

/** Keep running under the key of the user's action, which its retries reuse. */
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
