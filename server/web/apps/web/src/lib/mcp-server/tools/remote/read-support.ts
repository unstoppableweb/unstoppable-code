import {
  type Activity,
  type ChatSummary,
  type TaskSummary,
} from '@canopy/protocol/portable-tasks';
import {
  withRemoteControlAgentWatchers,
  type AgentReadResult,
  type AgentTask,
  type LiveReadHandle,
} from '@/lib/mcp-server/remotes/reads';
import { toolError } from '../../tool-errors';
import type { DirectTaskChanges } from './direct-task-wait';

export type ConnectedWaitRuntime = {
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
};

const defaultRuntime: ConnectedWaitRuntime = {
  now: () => Date.now(),
  sleep: (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
};

export function reapplyConnectedChatWatchers(
  chats: readonly AgentTask[],
  entities: readonly LiveReadHandle['snapshot']['entities'][number][],
): AgentTask[] {
  return chats.map((chat) => withRemoteControlAgentWatchers(chat, entities));
}

type BoundedRead<T> = { completed: true; value: T } | { completed: false };

function boundedRead<T>(
  read: () => Promise<T>,
  deadline: number,
  runtime: ConnectedWaitRuntime,
): Promise<BoundedRead<T>> {
  const remaining = deadline - runtime.now();
  if (remaining <= 0) return Promise.resolve({ completed: false });

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ completed: false });
    }, remaining);
    let pending: Promise<T>;
    try {
      pending = read();
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    void pending.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(
          runtime.now() <= deadline
            ? { completed: true, value }
            : { completed: false },
        );
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const READ_METADATA_FIELDS = new Set([
  'source',
  'observedAt',
  'observationKind',
]);

function substantiveSummary(summary: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(summary).filter(([key]) => !READ_METADATA_FIELDS.has(key)),
  );
}

export function taskActivityFingerprint(
  task: TaskSummary,
  chats: readonly ChatSummary[],
): string {
  return JSON.stringify({
    task: substantiveSummary(task),
    chats: chats.map((chat) => substantiveSummary(chat)),
  });
}

export function chatActivityFingerprint(chat: ChatSummary): string {
  return JSON.stringify(substantiveSummary(chat));
}

export function chatActivityIsIdle(activity: Activity): boolean {
  return activity.status === 'idle';
}

export function taskActivityIsIdle(task: TaskSummary): boolean {
  return task.activity.status === 'idle' && task.setup !== 'pending';
}

export function taskAgentIsIdle(task: TaskSummary): boolean {
  return task.activity.agent?.state === 'idle';
}

export function chatAgentIsIdle(chat: ChatSummary): boolean {
  return chat.activity.agent?.state === 'idle';
}

export type ConnectedWaitUntil = 'change' | 'idle' | 'agent_idle';

const FIRST_STATUS_READ_MS = 10_000;

export async function waitForConnectedSnapshot<T>(options: {
  timeoutSeconds: number;
  until: ConnectedWaitUntil;
  read: (deadline: Date) => Promise<AgentReadResult<T>>;
  changed: (baseline: T, current: T) => boolean;
  initiallyChanged?: (initial: T) => boolean;
  idle: (value: T, until: Exclude<ConnectedWaitUntil, 'change'>) => boolean;
  deadlineMessage: string;
  subscribe?: () => Promise<
    | { ok: true; changes: DirectTaskChanges }
    | { ok: false; error: import('../../tool-errors').ToolError }
  >;
  runtime?: ConnectedWaitRuntime;
}): Promise<
  | { ok: true; value: T; changed: boolean; timedOut: boolean }
  | { ok: false; error: import('../../tool-errors').ToolError }
> {
  const runtime = options.runtime ?? defaultRuntime;
  const startedAt = runtime.now();
  const timeoutMs = Math.min(25, Math.max(1, options.timeoutSeconds)) * 1_000;
  const deadline = startedAt + timeoutMs;
  const firstReadDeadline = Math.max(
    deadline,
    startedAt + FIRST_STATUS_READ_MS,
  );
  let changes: DirectTaskChanges | null = null;
  try {
    if (options.subscribe !== undefined) {
      const subscribed = await boundedRead(
        options.subscribe,
        firstReadDeadline,
        runtime,
      );
      if (!subscribed.completed) {
        return {
          ok: false,
          error: toolError('deadline_exceeded', options.deadlineMessage),
        };
      }
      if (!subscribed.value.ok) return subscribed.value;
      changes = subscribed.value.changes;
    }
    return await waitWithChanges(
      options,
      runtime,
      { deadline, firstReadDeadline },
      changes,
    );
  } finally {
    changes?.close();
  }
}

async function waitWithChanges<T>(
  options: Parameters<typeof waitForConnectedSnapshot<T>>[0],
  runtime: ConnectedWaitRuntime,
  {
    deadline,
    firstReadDeadline,
  }: { readonly deadline: number; readonly firstReadDeadline: number },
  changes: DirectTaskChanges | null,
): ReturnType<typeof waitForConnectedSnapshot<T>> {
  const first = await boundedRead(
    () => options.read(new Date(firstReadDeadline)),
    firstReadDeadline,
    runtime,
  );
  if (!first.completed) {
    return {
      ok: false,
      error: toolError('deadline_exceeded', options.deadlineMessage),
    };
  }
  if (!first.value.ok) return first.value;

  const baseline = first.value.value;
  let current = baseline;
  const initiallyChanged = options.initiallyChanged?.(baseline) ?? false;
  let changed = initiallyChanged;
  const conditionMet = (): boolean =>
    options.until === 'change' ? changed : options.idle(current, options.until);
  if (conditionMet()) {
    return { ok: true, value: current, changed, timedOut: false };
  }

  let delayMs = 500;
  while (runtime.now() < deadline) {
    const remaining = deadline - runtime.now();
    if (changes !== null) {
      const next = await changes.next(remaining, runtime.signal);
      if (next === 'closed') {
        return {
          ok: false,
          error: toolError(
            'host_offline',
            'The computer disconnected while this was being followed.',
          ),
        };
      }
      if (next === 'aborted') {
        return {
          ok: false,
          error: toolError('cancelled', 'The wait was cancelled.'),
        };
      }
      if (next === 'timeout' || runtime.now() >= deadline) break;
    } else {
      const slept = await boundedRead(
        () => runtime.sleep(Math.min(delayMs, remaining)),
        deadline,
        runtime,
      );
      if (!slept.completed || runtime.now() >= deadline) break;
    }

    const polled = await boundedRead(
      () => options.read(new Date(deadline)),
      deadline,
      runtime,
    );
    if (!polled.completed) break;
    if (!polled.value.ok) return polled.value;
    current = polled.value.value;
    changed = initiallyChanged || options.changed(baseline, current);
    if (conditionMet()) {
      return { ok: true, value: current, changed, timedOut: false };
    }
    delayMs = Math.min(delayMs * 2, 1_000);
  }

  return { ok: true, value: current, changed, timedOut: true };
}
