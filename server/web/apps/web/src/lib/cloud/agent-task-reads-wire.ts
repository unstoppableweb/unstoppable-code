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

function maskToolArgs(args: unknown): unknown {
  if (typeof args === 'string') return redactToolCallInput(args);
  if (typeof args !== 'object' || args === null) return args;
  const text = JSON.stringify(args);
  const masked = redactToolCallInput(text);
  if (masked === text) return args;
  const parsed: unknown = JSON.parse(masked);
  return parsed;
}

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
      readonly tasks: readonly unknown[];
      readonly nextCursor: string | null;
      readonly snapshotId: string;
    };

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
      readonly nextMessageBefore: string | null;
      readonly nextEventBefore: string | null;
    };

export function readAgentTaskTranscriptPage(
  body: unknown,
): AgentTaskTranscriptPage {
  const page = transcriptPageSchema.safeParse(body);
  if (!page.success) return { supported: false };
  return {
    supported: true,
    ...page.data,
    task: maskCoreAgentTaskRow(page.data.task),
    messages: page.data.messages.map((message) =>
      maskCoreTaskUserMessage(message, { inTask: true }),
    ),
    events: page.data.events.map(maskCoreAgentTaskEvent),
  };
}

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
