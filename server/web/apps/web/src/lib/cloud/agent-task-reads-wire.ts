/**
 * Readers for Core's scoped task reads (REG-3089): task summaries, the paged
 * task list and backward task transcripts. Each reader says whether Core
 * answered with the REG-3089 shape, so a caller falls back to today's
 * behaviour against an older Core instead of trusting a partial answer.
 */
import { redactToolCallInput } from '@canopy/agent-transcript/lib/tool-call-input-redaction';
import { z } from 'zod';
import {
  isJsonRecord,
  maskCoreAgentTaskRow,
  maskCoreTaskUserMessage,
  maskTextField,
  withField,
} from './core-row-masking';
import { parseCoreAgentTask } from './core-wire';

/** Core's task id: hex UUID shaped, any version (Core mints v8-style ids). */
const AGENT_TASK_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAgentTaskId(value: string): boolean {
  return AGENT_TASK_ID.test(value);
}

const countSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  liveCount: z.number().int().nonnegative(),
});

const summaryItemSchema = z.object({
  agentSessionId: z.string().min(1),
  lastActivityAt: z.string().nullable().optional(),
  counts: z.object({
    subagent: countSchema,
    background: countSchema,
  }),
});

const summaryPageSchema = z.object({
  agentTaskSummariesV2: z.literal(true),
  items: z.array(z.unknown()),
  nextCursor: z.string().min(1).nullable(),
});

/** One session's counts. Live excludes idle `waiting` tasks. */
export interface AgentTaskSessionCounts {
  readonly agentSessionId: string;
  readonly subagentTotal: number;
  readonly subagentLive: number;
  readonly backgroundLive: number;
  readonly lastActivityAt: string | null;
}

export type AgentTaskSummaryPage =
  | { readonly supported: false }
  | {
      readonly supported: true;
      readonly items: readonly AgentTaskSessionCounts[];
      readonly nextCursor: string | null;
    };

/** A summaries page, or `supported: false` for a Core without REG-3089. */
export function readAgentTaskSummaryPage(body: unknown): AgentTaskSummaryPage {
  const page = summaryPageSchema.safeParse(body);
  if (!page.success) return { supported: false };
  const items: AgentTaskSessionCounts[] = [];
  for (const candidate of page.data.items) {
    const item = summaryItemSchema.safeParse(candidate);
    if (!item.success) continue;
    items.push({
      agentSessionId: item.data.agentSessionId.toLowerCase(),
      subagentTotal: item.data.counts.subagent.totalCount,
      subagentLive: item.data.counts.subagent.liveCount,
      backgroundLive: item.data.counts.background.liveCount,
      lastActivityAt: item.data.lastActivityAt ?? null,
    });
  }
  return { supported: true, items, nextCursor: page.data.nextCursor };
}

/*
 * Credential masking of Core's raw rows (CAN-9899). The task list route, the
 * task transcript route and the web core transcript page send these rows on
 * as Core wrote them, so the page readers below mask them first, for every
 * caller, with the rule the browser applies when it parses the same rows
 * (CAN-9881, `core-wire.ts`). Masking is idempotent, so the browser masking
 * again reads the same values; only a string tool result whose prompt was
 * masked is re-sent as compact JSON. It is a heuristic: a credential the
 * shared vocabulary does not recognise, or a row in a shape not read here,
 * passes through. The task row and message rules live in `core-row-masking.ts`.
 */

/** A tool call's `args`: a string as is, an object or array as JSON text. */
function maskToolArgs(args: unknown): unknown {
  if (typeof args === 'string') return redactToolCallInput(args);
  if (typeof args !== 'object' || args === null) return args;
  const text = JSON.stringify(args);
  const masked = redactToolCallInput(text);
  if (masked === text) return args;
  const parsed: unknown = JSON.parse(masked);
  return parsed;
}

/** A tool result's top-level `prompt` (a Codex collaboration's) masked. */
function maskToolResultPrompt(result: unknown): unknown {
  if (isJsonRecord(result)) return maskTextField(result, 'prompt');
  if (typeof result !== 'string' || !result.trimStart().startsWith('{'))
    return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return result;
  }
  if (!isJsonRecord(parsed)) return result;
  const masked = maskTextField(parsed, 'prompt');
  return masked === parsed ? result : JSON.stringify(masked);
}

/**
 * A raw Core session event row (`{taskId, seq, type, payload}`) with a tool
 * call's `args`, a tool result's `prompt` and a task upsert's task row
 * masked; any other row is returned as is.
 */
function maskCoreAgentTaskEvent(event: unknown): unknown {
  if (!isJsonRecord(event) || !isJsonRecord(event.payload)) return event;
  const { payload } = event;
  switch (event.type) {
    case 'tool.call':
      return withField(
        event,
        'payload',
        withField(payload, 'args', maskToolArgs(payload.args)),
      );
    case 'tool.result':
      return withField(
        event,
        'payload',
        withField(payload, 'result', maskToolResultPrompt(payload.result)),
      );
    case 'task.upsert':
      return withField(
        event,
        'payload',
        withField(payload, 'task', maskCoreAgentTaskRow(payload.task)),
      );
    default:
      return event;
  }
}

const taskListPageSchema = z.object({
  tasks: z.array(z.unknown()),
  nextCursor: z.string().min(1).nullable(),
  snapshotId: z.string().min(1),
});

export type AgentTaskListPage =
  | { readonly supported: false }
  | {
      readonly supported: true;
      /** Core's task rows that parse, masked (CAN-9899). */
      readonly tasks: readonly unknown[];
      readonly nextCursor: string | null;
      readonly snapshotId: string;
    };

/** A task list page, or `supported: false` for a Core without cursors. */
export function readAgentTaskListPage(body: unknown): AgentTaskListPage {
  const page = taskListPageSchema.safeParse(body);
  if (!page.success) return { supported: false };
  return {
    supported: true,
    tasks: page.data.tasks
      .filter((task) => parseCoreAgentTask(task).ok)
      .map(maskCoreAgentTaskRow),
    nextCursor: page.data.nextCursor,
    snapshotId: page.data.snapshotId,
  };
}

const decimal = z
  .union([z.string().regex(/^\d{1,18}$/), z.number().int().nonnegative()])
  .transform(String);

const transcriptPageSchema = z.object({
  task: z.unknown(),
  messages: z.array(z.unknown()),
  events: z.array(z.unknown()),
  nextMessageBefore: decimal.nullable(),
  nextEventBefore: decimal.nullable(),
});

export type AgentTaskTranscriptPage =
  | { readonly supported: false }
  | {
      readonly supported: true;
      readonly task: unknown;
      readonly messages: readonly unknown[];
      readonly events: readonly unknown[];
      /** The oldest message seq returned when older messages exist. */
      readonly nextMessageBefore: string | null;
      /** The oldest event seq returned when older events exist. */
      readonly nextEventBefore: string | null;
    };

/** A backward transcript page, or `supported: false` for a forward-only Core. */
export function readAgentTaskTranscriptPage(
  body: unknown,
): AgentTaskTranscriptPage {
  const page = transcriptPageSchema.safeParse(body);
  if (!page.success) return { supported: false };
  return {
    supported: true,
    ...page.data,
    task: maskCoreAgentTaskRow(page.data.task),
    // Every row here is the task's: its USER messages are the spawn prompt
    // and the parent agent's later messages (CAN-9901).
    messages: page.data.messages.map((message) =>
      maskCoreTaskUserMessage(message, { inTask: true }),
    ),
    events: page.data.events.map(maskCoreAgentTaskEvent),
  };
}

/**
 * The opaque `before` cursor of the web's transcript route: Core's message
 * and event bounds. An exhausted stream is held at `0`, because an absent
 * bound would restart that stream from its newest row.
 */
export interface AgentTaskTranscriptBefore {
  readonly messageBefore: string;
  readonly eventBefore: string;
}

const beforeSchema = z.object({
  v: z.literal(1),
  m: z.string().regex(/^\d{1,18}$/),
  e: z.string().regex(/^\d{1,18}$/),
});

export function encodeAgentTaskTranscriptBefore(
  nextMessageBefore: string | null,
  nextEventBefore: string | null,
): string | null {
  if (nextMessageBefore === null && nextEventBefore === null) return null;
  return Buffer.from(
    JSON.stringify({
      v: 1,
      m: nextMessageBefore ?? '0',
      e: nextEventBefore ?? '0',
    }),
  ).toString('base64url');
}

export function decodeAgentTaskTranscriptBefore(
  cursor: string,
): AgentTaskTranscriptBefore | null {
  if (cursor.length === 0 || cursor.length > 256) return null;
  try {
    const parsed = beforeSchema.safeParse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    return parsed.success
      ? { messageBefore: parsed.data.m, eventBefore: parsed.data.e }
      : null;
  } catch {
    return null;
  }
}
