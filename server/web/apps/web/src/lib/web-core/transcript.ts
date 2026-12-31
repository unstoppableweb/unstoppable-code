import 'server-only';
import {
  CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  CORE_QUERY_DEFINITIONS,
  CoreChatMessageMeterSchema,
  type CoreChatLatestCompaction,
  type CoreChatMessageMeter,
} from '@canopy/protocol/canopy-core';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import {
  isPersistedChatMessage,
  searchTranscriptMessages,
} from '@canopy/agent-transcript/lib/transcript-search';
import {
  AGENT_TASK_MAX_DEPTH,
  type AgentTaskRow,
} from '@canopy/protocol/cloud-session';
import type { z } from 'zod';
import {
  compareMessages,
  compareTurns,
  orderConversationMessages,
  outstandingRowIds,
} from '@/lib/cloud/turn-order';
import { keptSettingsWarningOf } from '@/lib/cloud/kept-settings-warnings-wire';
import { BACKGROUND_WORK_SETTINGS_KEPT } from '@/lib/cloud/background-work-wire';
import {
  CLOUD_HISTORY_TOOLS_UNAVAILABLE_NOTICE,
  CLOUD_HISTORY_TRUNCATED_NOTICE,
  CLOUD_WORKTREE_SESSION_REBUILT_NOTICE,
  coreUserMessageAttachments,
  parseCoreArtifact,
  readCoreMessageModel,
  readCoreMessageUsage,
} from '@/lib/cloud/core-wire';
import { coreArtifactToAttachmentPart } from '@/lib/cloud/core-artifact-part';
import type { ChatViewer } from '@/lib/web-core/chat';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { webCorePrincipalId } from '@/lib/web-core/identity';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  WebCoreError,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import {
  blocksCursorOrdinal,
  boundedBlocksPage,
  inlineBodyField,
  inlineBodyRange,
  rawBlocksPage,
  type BlocksCursorBinding,
} from '@/lib/web-core/transcript-content';

const DEFINITION = CORE_QUERY_DEFINITIONS['core.chat.transcript.page'];
const CONTENT = CORE_QUERY_DEFINITIONS['core.chat.content.read'];
const BLOCKS = CORE_QUERY_DEFINITIONS['core.chat.transcript.blocks.page'];
const SEARCH = CORE_QUERY_DEFINITIONS['core.chat.transcript.search'];
type SearchParams = z.output<typeof SEARCH.params>;
type SearchResult = z.input<typeof SEARCH.result>;
type Params = z.output<typeof DEFINITION.params>;
type Result = z.input<typeof DEFINITION.result>;
type Message = Result['messages'][number];
export type WebCoreContentParams = z.output<typeof CONTENT.params>;
export type WebCoreBlocksParams = z.output<typeof BLOCKS.params>;
type ContentResult = z.input<typeof CONTENT.result>;
type BlocksResult = z.input<typeof BLOCKS.result>;

const CORE_MAX_READ = 100;
const PAGE_SIZE = CORE_MAX_READ / 2;
const WALKED_PAGE_SIZE = 100;
const MAX_HISTORY_READS = 20;

type ToolActivity =
  | {
      readonly kind: 'call';
      readonly sourceKey?: string;
      readonly call: {
        readonly toolCallId?: string;
        readonly toolName: string;
        readonly input: string;
        readonly taskId?: string;
        readonly sourceKey?: string;
      };
    }
  | {
      readonly kind: 'result';
      readonly sourceKey?: string;
      readonly result: {
        readonly toolCallId?: string;
        readonly toolName?: string;
        readonly output: string;
        readonly isError: boolean;
        readonly taskId?: string;
        readonly sourceKey?: string;
      };
    };

export interface TranscriptHistory {
  readonly messages: readonly {
    readonly id: string;
    readonly role: 'USER' | 'ASSISTANT' | 'SYSTEM' | 'TOOL';
    readonly content: unknown;
    readonly contentBlocks?: readonly unknown[];
    readonly createdAt: string;
    readonly seq: number;
    readonly turnId?: string | null;
    readonly historySegment?: number;
    readonly [field: string]: unknown;
  }[];
  readonly hasMoreHistory: boolean;
  readonly historyCursor: string | null;
  readonly historyCount?: number;
  readonly toolActivity?: readonly ToolActivity[];
  readonly turns?: readonly {
    readonly turnId: string;
    readonly status: string;
    readonly queueOrder: string;
    readonly historySegment?: number;
    readonly userMessageId?: string;
    readonly assistantMessageId?: string | null;
    readonly clientRequestId?: string | null;
    readonly startedAt?: string | null;
    readonly completedAt?: string | null;
    readonly origin?: string;
    readonly wake?: unknown;
  }[];
  readonly historyIncomplete?: true;
  readonly keptSettingsWarnings?: readonly unknown[];
  readonly latestCompaction?: CoreChatLatestCompaction;
  readonly tasks?: readonly Pick<
    AgentTaskRow,
    'taskId' | 'kind' | 'spawnToolCallId'
  >[];
}

export interface OpenedTranscript {
  readonly snapshot: TranscriptHistory;
  readonly revision: number;
  readonly older: (historyCursor: string) => Promise<TranscriptHistory>;
  readonly authors?: TurnAuthorLookup;
  readonly chained?: true;
}

export type TurnAuthorLookup = (clientRequestIds: readonly string[]) => Promise<
  Readonly<
    Record<
      string,
      {
        readonly userId: string;
        readonly name: string;
        readonly image: string | null;
      }
    >
  >
>;

export async function turnAuthorsOf(
  messages: readonly Message[],
  turns: TranscriptHistory['turns'],
  lookup: TurnAuthorLookup | undefined,
): Promise<(message: Message) => Message> {
  const requestIdOf = new Map(
    (turns ?? []).flatMap((turn) =>
      turn.userMessageId !== undefined &&
      typeof turn.clientRequestId === 'string'
        ? [[turn.userMessageId, turn.clientRequestId] as const]
        : [],
    ),
  );
  const requestId = (message: Message): string | undefined =>
    message.role === 'user' ? requestIdOf.get(message.id) : undefined;
  const asked = [
    ...new Set(messages.flatMap((message) => requestId(message) ?? [])),
  ];
  if (lookup === undefined || asked.length === 0) return (message) => message;
  const authors = await lookup(asked);
  return (message) => {
    const id = requestId(message);
    const author = id === undefined ? undefined : authors[id];
    return author === undefined
      ? message
      : {
          ...message,
          author: {
            userId: author.userId,
            name: author.name,
            image: author.image,
          },
        };
  };
}

export interface HistoryWindow {
  readonly offset?: number;
  readonly limit: number;
}

export interface WebCoreTranscriptSource {
  open(
    session: WebCoreSession,
    scope: Params['scope'],
    target?: Params['target'],
    window?: HistoryWindow,
  ): Promise<OpenedTranscript | null>;
}

type OpenTranscript = (
  window?: HistoryWindow,
) => Promise<OpenedTranscript | null>;

const ROLES = {
  USER: 'user',
  ASSISTANT: 'assistant',
  SYSTEM: 'system',
} as const;

function text(content: unknown): Message['blocks'] {
  const body = Array.isArray(content)
    ? content
        .flatMap((part) =>
          field(part, 'type') === 'text' ? (field(part, 'text') ?? []) : [],
        )
        .join('\n\n')
    : typeof content === 'string'
      ? content
      : '';
  return body.length > 0 ? [{ type: 'text', text: body }] : [];
}

const toolKey = (sourceKey: string | undefined, toolCallId: string): string =>
  `${sourceKey ?? ''}\u0000${toolCallId}`;

const taskScope = (taskId: string): string => `\u0001task:${taskId}`;

function field(value: unknown, name: string): string | undefined {
  const read: unknown =
    typeof value === 'object' && value !== null
      ? Reflect.get(value, name)
      : undefined;
  return typeof read === 'string' ? read : undefined;
}

function assistantBlocks(
  blocks: readonly unknown[],
  sourceKey: string | undefined,
  tools: ReadonlyMap<string, readonly ToolActivity[]>,
): Message['blocks'] {
  return blocks.flatMap((block): Message['blocks'] => {
    const type = field(block, 'type');
    const body = field(block, 'text');
    if (type === 'text' && body) return [{ type: 'text', text: body }];
    if (type === 'reasoning' && body) return [{ type: 'thinking', text: body }];
    const toolUseId = field(block, 'toolCallId');
    const toolName = field(block, 'toolName');
    if (type !== 'tool_call' || !toolUseId || !toolName) return [];
    const activity = tools.get(toolKey(sourceKey, toolUseId)) ?? [];
    const call = activity.find((entry) => entry.kind === 'call');
    return [
      {
        type: 'tool_use',
        toolUseId,
        toolName,
        input: call?.kind === 'call' ? call.call.input : '',
      },
      ...activity.flatMap((entry) =>
        entry.kind === 'result'
          ? [
              {
                type: 'tool_result',
                toolUseId,
                toolName: entry.result.toolName ?? toolName,
                output: entry.result.output,
                isError: entry.result.isError,
              },
            ]
          : [],
      ),
    ];
  });
}

function legacyAssistantBlocks(
  row: TranscriptHistory['messages'][number],
  sourceKey: string | undefined,
  tools: ReadonlyMap<string, readonly ToolActivity[]>,
): Message['blocks'] {
  const prefix = toolKey(sourceKey, '');
  const calls = [...tools].flatMap(([key, activity]) => {
    const toolName = activity
      .map((entry) =>
        entry.kind === 'call' ? entry.call.toolName : entry.result.toolName,
      )
      .find((name) => name !== undefined && name.length > 0);
    return sourceKey !== undefined && key.startsWith(prefix) && toolName
      ? [{ type: 'tool_call', toolCallId: key.slice(prefix.length), toolName }]
      : [];
  });
  return [...assistantBlocks(calls, sourceKey, tools), ...text(row.content)];
}

const CLAUDE_SPAWN_TOOLS: ReadonlySet<string> = new Set(['Task', 'Agent']);

interface TranscriptTools {
  readonly byKey: ReadonlyMap<string, readonly ToolActivity[]>;
  readonly spawnByTaskId: ReadonlyMap<string, string>;
}

function transcriptMessage(
  row: TranscriptHistory['messages'][number],
  tools: TranscriptTools,
  cancelled: ReadonlySet<string>,
): Message[] {
  const taskId = typeof row.taskId === 'string' ? row.taskId : undefined;
  const parentToolUseId =
    taskId === undefined ? undefined : tools.spawnByTaskId.get(taskId);
  if (
    row.role === 'TOOL' ||
    (row.role === 'SYSTEM' && row.source === 'task_notification') ||
    (taskId !== undefined &&
      (parentToolUseId === undefined || row.role !== 'ASSISTANT'))
  )
    return [];
  const timestamp = Date.parse(row.createdAt);
  if (!Number.isFinite(timestamp))
    throw refuse('internal', 'A transcript row has no readable time.');
  const scope =
    taskId === undefined ? field(row, 'sourceKey') : taskScope(taskId);
  const attachments =
    row.role === 'USER'
      ? coreUserMessageAttachments(row.attachments, row.additionalContext)
      : undefined;
  const parts =
    row.role === 'ASSISTANT' && Array.isArray(row.artifacts)
      ? row.artifacts.flatMap((each: unknown) => {
          const artifact = parseCoreArtifact(each);
          return artifact.ok
            ? [coreArtifactToAttachmentPart(artifact.value)]
            : [];
        })
      : [];
  return [
    {
      id: row.id,
      role: ROLES[row.role],
      blocks:
        row.role !== 'ASSISTANT'
          ? text(row.content)
          : row.contentBlocks?.length
            ? assistantBlocks(row.contentBlocks, scope, tools.byKey)
            : legacyAssistantBlocks(row, scope, tools.byKey),
      timestamp,
      ...(parentToolUseId === undefined ? {} : { parentToolUseId }),
      ...(cancelled.has(row.id) ? { cancelled: true } : {}),
      ...(attachments === undefined ? {} : { attachments }),
      ...(parts.length === 0 ? {} : { parts }),
    },
  ];
}

function cancelledPrompts(
  turns: NonNullable<TranscriptHistory['turns']>,
  rows: TranscriptHistory['messages'],
): Set<string> {
  const replied = new Set(
    rows.flatMap((row) =>
      row.role !== 'USER' &&
      row.taskId === undefined &&
      typeof row.turnId === 'string'
        ? [row.turnId]
        : [],
    ),
  );
  return new Set(
    turns.flatMap((turn) =>
      turn.status === 'CANCELLED' &&
      turn.userMessageId !== undefined &&
      typeof turn.assistantMessageId !== 'string' &&
      !replied.has(turn.turnId)
        ? [turn.userMessageId]
        : [],
    ),
  );
}

type Row = TranscriptHistory['messages'][number];
type Turn = NonNullable<TranscriptHistory['turns']>[number];

const TIMER_OUTCOMES: Readonly<
  Record<string, 'completed' | 'failed' | 'cancelled'>
> = {
  COMPLETED: 'completed',
  FAILED: 'failed',
  INTERRUPTED: 'cancelled',
  CANCELLED: 'cancelled',
};

function turnTimer(turn: Turn | undefined): Message[] {
  const outcome = turn === undefined ? undefined : TIMER_OUTCOMES[turn.status];
  if (
    turn === undefined ||
    outcome === undefined ||
    turn.userMessageId === undefined ||
    (turn.origin === 'task_notification' && turn.wake !== undefined)
  )
    return [];
  const startedAt = Date.parse(turn.startedAt ?? '');
  const completedAt = Date.parse(turn.completedAt ?? '');
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt)) return [];
  return [
    {
      id: `${turn.userMessageId}:turn-timer`,
      role: 'system',
      blocks: [
        {
          type: 'turn_timer',
          turnId: turn.turnId,
          userMessageId: turn.userMessageId,
          startedAt,
          pausedAt: null,
          resumedAt: null,
          accumulatedPausedDurationMs: 0,
          completedAt,
          outcome,
        },
      ],
      timestamp: startedAt,
    },
  ];
}

function notice(row: Row, key: string, body: string): Message {
  const timestamp = Date.parse(row.createdAt);
  if (!Number.isFinite(timestamp))
    throw refuse('internal', 'A transcript row has no readable time.');
  return {
    id: `${row.id}:harness-warning:${key}`,
    role: 'system',
    blocks: [{ type: 'text', text: body }],
    timestamp,
  };
}

function presented(
  rows: readonly Row[],
  turns: readonly Turn[],
  tools: TranscriptTools,
  cancelled: ReadonlySet<string>,
  history: {
    readonly cut: boolean;
    readonly keptSettingsWarnings?: readonly unknown[];
  },
): Message[][] {
  const turnsById = new Map(turns.map((turn) => [turn.turnId, turn]));
  const own = rows.filter((row) => row.taskId === undefined);
  const ownIds = new Set(own.map((row) => row.id));
  const lastOfTurn = new Map(
    own.flatMap((row) => {
      const answer =
        typeof row.turnId === 'string'
          ? turnsById.get(row.turnId)?.assistantMessageId
          : undefined;
      return typeof row.turnId === 'string' &&
        (typeof answer !== 'string' || ownIds.has(answer))
        ? [[row.turnId, row.id] as const]
        : [];
    }),
  );
  const warnings = new Map<string, string>();
  for (const entry of history.keptSettingsWarnings ?? []) {
    const warning = keptSettingsWarningOf(entry);
    if (warning && !warnings.has(warning.sourceKey))
      warnings.set(warning.sourceKey, warning.text);
  }
  const cutAt =
    history.cut && !own.some((row) => row.historyIncomplete === true)
      ? own[0]?.id
      : undefined;
  let previous: Row | undefined;
  return rows.map((row) => {
    const shown = transcriptMessage(row, tools, cancelled);
    if (row.taskId !== undefined) return shown;
    const before: Message[] = [];
    if (row.historyIncomplete === true || row.id === cutAt)
      before.push(
        notice(row, 'history-truncated', CLOUD_HISTORY_TRUNCATED_NOTICE),
      );
    if (
      previous !== undefined &&
      (previous.historySegment ?? 0) < (row.historySegment ?? 0)
    )
      before.push(
        notice(
          row,
          'worktree-session-rebuilt',
          CLOUD_WORKTREE_SESSION_REBUILT_NOTICE,
        ),
      );
    previous = row;
    const sourceKey = field(row, 'sourceKey');
    const warning =
      row.role === 'ASSISTANT' && sourceKey !== undefined
        ? warnings.get(sourceKey)
        : undefined;
    if (sourceKey !== undefined && warning !== undefined) {
      warnings.delete(sourceKey);
      before.push(
        notice(row, `${BACKGROUND_WORK_SETTINGS_KEPT}:${sourceKey}`, warning),
      );
    }
    return [
      ...before,
      ...shown,
      ...(typeof row.turnId === 'string' &&
      lastOfTurn.get(row.turnId) === row.id
        ? turnTimer(turnsById.get(row.turnId))
        : []),
      ...(row.historyToolActivityIncomplete === true
        ? [
            notice(
              row,
              'history-tools-unavailable',
              CLOUD_HISTORY_TOOLS_UNAVAILABLE_NOTICE,
            ),
          ]
        : []),
    ];
  });
}

function toolsOf(
  pages: readonly TranscriptHistory[],
  tasks: TranscriptHistory['tasks'],
): TranscriptTools {
  const byKey = new Map<string, ToolActivity[]>();
  const spawnCalls = new Set<string>();
  const callTurns = new Map<string, string | null>();
  const note = (id: string | undefined, turn: string | undefined): void => {
    if (id === undefined || turn === undefined) return;
    const seen = callTurns.get(id);
    callTurns.set(id, seen === undefined || seen === turn ? turn : null);
  };
  const activity = pages.flatMap((each) => each.toolActivity ?? []);
  const ownTurn = (entry: ToolActivity): string | undefined =>
    entry.sourceKey ??
    field(entry.kind === 'call' ? entry.call : entry.result, 'sourceKey');
  for (const row of pages.flatMap((each) => each.messages))
    if (row.role === 'ASSISTANT' && row.taskId === undefined)
      for (const block of row.contentBlocks ?? [])
        note(field(block, 'toolCallId'), field(row, 'sourceKey'));
  for (const entry of activity) {
    const detail = entry.kind === 'call' ? entry.call : entry.result;
    if (detail.taskId === undefined) note(detail.toolCallId, ownTurn(entry));
  }
  for (const entry of activity) {
    const detail = entry.kind === 'call' ? entry.call : entry.result;
    if (detail.toolCallId === undefined) continue;
    const key = toolKey(
      detail.taskId === undefined
        ? (ownTurn(entry) ?? callTurns.get(detail.toolCallId) ?? undefined)
        : taskScope(detail.taskId),
      detail.toolCallId,
    );
    byKey.set(key, [...(byKey.get(key) ?? []), entry]);
    if (entry.kind === 'call' && CLAUDE_SPAWN_TOOLS.has(entry.call.toolName))
      spawnCalls.add(detail.toolCallId);
  }
  const spawnByTaskId = new Map<string, string>();
  for (const task of tasks ?? [])
    if (
      task.kind === 'subagent' &&
      task.spawnToolCallId !== null &&
      spawnCalls.has(task.spawnToolCallId)
    )
      spawnByTaskId.set(task.taskId, task.spawnToolCallId);
  return { byKey, spawnByTaskId };
}

const USD_AMOUNT = /^-?\d+(\.\d+)?$/;

function messageMeter(
  row: TranscriptHistory['messages'][number],
): CoreChatMessageMeter | undefined {
  if (row.role !== 'ASSISTANT') return undefined;
  const model = readCoreMessageModel(row.model);
  const usage = readCoreMessageUsage(row.usage);
  const amount = (value: unknown): string | undefined =>
    typeof value === 'string' && USD_AMOUNT.test(value) ? value : undefined;
  const costUsd = amount(row.costUsd);
  const incurredCostUsd = amount(row.incurredCostUsd);
  const sourceKey = field(row, 'sourceKey');
  const meter = CoreChatMessageMeterSchema.safeParse({
    ...(model === undefined
      ? {}
      : {
          model: {
            id: model.id,
            ...(model.label === undefined ? {} : { name: model.label }),
            ...(model.contextWindow === undefined
              ? {}
              : { contextWindow: model.contextWindow }),
          },
        }),
    ...(usage === undefined ? {} : { usage }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(incurredCostUsd === undefined ? {} : { incurredCostUsd }),
    ...(row.costBilledViaLlmProxy === true
      ? { costBilledViaLlmProxy: true }
      : {}),
    ...(sourceKey === undefined || sourceKey === '' ? {} : { sourceKey }),
  });
  return meter.success && Object.keys(meter.data).length > 0
    ? meter.data
    : undefined;
}

function withMeters(
  rows: TranscriptHistory['messages'],
): (message: Message) => Message {
  const meters = new Map(
    rows.flatMap((row) => {
      const meter = messageMeter(row);
      return meter === undefined ? [] : [[row.id, meter] as const];
    }),
  );
  return (message) => {
    const meter = meters.get(message.id);
    return meter === undefined || message.role !== 'assistant'
      ? message
      : { ...message, meter };
  };
}

export function transcriptMessagesById(
  history: TranscriptHistory,
  options: { readonly meters?: boolean } = {},
): Map<string, Message[]> {
  const tools = toolsOf([history], history.tasks);
  const cancelled = cancelledPrompts(history.turns ?? [], history.messages);
  const rows = orderConversationMessages(history.turns ?? [], history.messages);
  const shown = presented(rows, history.turns ?? [], tools, cancelled, {
    cut: history.historyIncomplete === true && !history.hasMoreHistory,
    keptSettingsWarnings: history.keptSettingsWarnings,
  });
  const meter = options.meters === true ? withMeters(rows) : undefined;
  const byId = new Map(
    rows.map((row, index) => {
      const messages = shown[index] ?? [];
      return [row.id, meter === undefined ? messages : messages.map(meter)];
    }),
  );
  for (const row of history.messages)
    if (!byId.has(row.id)) byId.set(row.id, []);
  return byId;
}

const SUBAGENT_ROWS_PER_SPAWN = 200;

function parentOf(message: Message): string | undefined {
  return typeof message.parentToolUseId === 'string'
    ? message.parentToolUseId
    : undefined;
}

function subagentRows(ordered: readonly Message[]): Map<string, Message[]> {
  const children = new Map<string, Message[]>();
  for (const message of ordered) {
    const parent = parentOf(message);
    if (parent === undefined) continue;
    const rows = children.get(parent) ?? [];
    rows.push(message);
    children.set(parent, rows);
  }
  for (const [parent, rows] of children)
    if (rows.length > SUBAGENT_ROWS_PER_SPAWN)
      children.set(parent, rows.slice(-SUBAGENT_ROWS_PER_SPAWN));
  return children;
}

function withSubagentRows(
  rows: readonly Message[],
  children: ReadonlyMap<string, readonly Message[]>,
): Message[] {
  const out: Message[] = [];
  const visit = (message: Message, depth: number): void => {
    out.push(message);
    if (depth >= AGENT_TASK_MAX_DEPTH) return;
    for (const block of message.blocks) {
      const toolUseId = field(block, 'toolUseId');
      if (field(block, 'type') !== 'tool_use' || toolUseId === undefined)
        continue;
      for (const child of children.get(toolUseId) ?? [])
        visit(child, depth + 1);
    }
  };
  for (const row of rows) visit(row, 0);
  return out;
}

const unserved = (fields: readonly string[]): WebCoreError =>
  refuse('capability_unavailable', 'Cloud chats do not serve these fields.', {
    details: { unsupported: [...fields] },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });

const SCOPE_FIELDS = ['workspaceId', 'worktreeId', 'chatId'] as const;

function unservedFields(
  params: Pick<Params, 'archivedContainerId' | 'standaloneHistory'>,
  others: readonly string[] = [],
): readonly string[] {
  return [
    ...(['archivedContainerId', 'standaloneHistory'] as const).filter(
      (name) => params[name] !== undefined,
    ),
    ...others,
  ];
}

const CHILD_CURSOR_PREFIX = 'child-v1';

function childCursor(delegationId: string, before: number): string {
  return [CHILD_CURSOR_PREFIX, delegationId, String(before)].join(':');
}

function childCursorPosition(cursor: string, delegationId: string): number {
  const [prefix, id, position, ...rest] = cursor.split(':');
  const before = Number(position);
  if (
    prefix !== CHILD_CURSOR_PREFIX ||
    id !== delegationId ||
    rest.length > 0 ||
    !Number.isSafeInteger(before) ||
    before < 0
  )
    throw refuse('invalid_argument', 'The page cursor is not valid here.');
  return before;
}

function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw refuse('cancelled', 'The transcript read was cancelled.');
}

async function opened(
  open: OpenTranscript,
  signal: AbortSignal | undefined,
  window?: HistoryWindow,
): Promise<OpenedTranscript> {
  checkCancelled(signal);
  const transcript = await open(window);
  if (transcript === null)
    throw refuse(
      'capability_unavailable',
      'Conversation v1 chats have no paged transcript here.',
      { details: { reason: 'conversation_v1' } },
    );
  checkCancelled(signal);
  return transcript;
}

function projected(
  transcript: OpenedTranscript,
  pages: readonly TranscriptHistory[],
  cut: boolean,
  shown: (row: Row) => boolean = () => true,
): {
  readonly ordered: Message[];
  readonly turns: NonNullable<TranscriptHistory['turns']>;
  readonly rows: TranscriptHistory['messages'];
} {
  const { snapshot } = transcript;
  const tools = toolsOf(pages, snapshot.tasks);
  const turns = [
    ...new Map(
      pages
        .flatMap((each) => each.turns ?? [])
        .reverse()
        .map((turn) => [turn.turnId, turn]),
    ).values(),
  ];
  const rows = pages.flatMap((each) => each.messages);
  const order = orderConversationMessages(turns, rows);
  const ordered = presented(
    order,
    turns,
    tools,
    cancelledPrompts(turns, rows),
    { cut, keptSettingsWarnings: snapshot.keptSettingsWarnings },
  ).flatMap((each, index) => {
    const row = order[index];
    return row === undefined || shown(row) ? each : [];
  });
  return { ordered, turns, rows };
}

async function transcriptRows(
  transcript: OpenedTranscript,
  signal: AbortSignal | undefined,
): Promise<{
  readonly ordered: Message[];
  readonly revision: number;
  readonly turns: NonNullable<TranscriptHistory['turns']>;
  readonly rows: TranscriptHistory['messages'];
}> {
  const { snapshot } = transcript;
  const pages: TranscriptHistory[] = [snapshot];
  let cursor = snapshot.hasMoreHistory ? snapshot.historyCursor : null;
  while (cursor !== null) {
    checkCancelled(signal);
    if (pages.length > MAX_HISTORY_READS)
      throw refuse(
        'resource_exhausted',
        'The transcript is too long to page on this core.',
        { details: { reason: 'history_too_long' } },
      );
    const older = await transcript.older(cursor);
    pages.push(older);
    cursor = older.hasMoreHistory ? older.historyCursor : null;
  }
  checkCancelled(signal);
  const { ordered, turns, rows } = projected(
    transcript,
    pages,
    pages.some((each) => each.historyIncomplete === true),
  );
  return { ordered, revision: transcript.revision, turns, rows };
}

function pageStart(
  snapshot: TranscriptHistory,
  open: ReadonlySet<string>,
  offset: number | undefined,
  end: number,
): { readonly start: number; readonly first: Row | undefined } {
  const root = snapshot.messages.filter((row) => row.taskId === undefined);
  const own = root.filter((row) => !open.has(row.id)).sort(compareMessages);
  const openRows = root.filter((row) => open.has(row.id));
  const oldest = own[0];
  const from =
    offset ??
    Math.max(
      0,
      end -
        own.length -
        openRows.filter(
          (row) => oldest === undefined || compareMessages(row, oldest) > 0,
        ).length,
    );
  if (from === 0) return { start: 0, first: oldest };
  if (own.length + openRows.length < end - from)
    throw refuse(
      'internal',
      'Core answered a shorter history window than asked.',
    );
  const at = (row: Row, index: number): number =>
    from +
    index +
    openRows.filter((each) => compareMessages(each, row) < 0).length;
  const order = new Map(
    [...(snapshot.turns ?? [])]
      .sort(compareTurns)
      .map((turn, index) => [turn.turnId, index]),
  );
  const rank = own.map((row) =>
    typeof row.turnId === 'string' ? order.get(row.turnId) : undefined,
  );
  const earliest: number[] = [];
  for (let index = own.length - 1, low = Infinity; index >= 0; index -= 1) {
    low = Math.min(low, rank[index] ?? Infinity);
    earliest[index] = low;
  }
  let cut = -1;
  let latest = rank[0] ?? -1;
  for (let index = 1; index < own.length; index += 1) {
    const row = own[index];
    if (row === undefined || at(row, index) > end - PAGE_SIZE) break;
    if (latest < (earliest[index] ?? Infinity)) cut = index;
    latest = Math.max(latest, rank[index] ?? -1);
  }
  const first = own[cut];
  return first === undefined
    ? {
        start: end - PAGE_SIZE,
        first: own.find((row, index) => at(row, index) >= end - PAGE_SIZE),
      }
    : { start: at(first, cut), first };
}

async function walkedPage(
  transcript: OpenedTranscript,
  params: Params,
  delegation: Extract<Params['target'], { kind: 'delegation' }> | undefined,
  signal: AbortSignal | undefined,
): Promise<Result> {
  const { ordered, revision, turns, rows } = await transcriptRows(
    transcript,
    signal,
  );
  const revised = params.revision === CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION;
  const all = ordered.filter((message) => parentOf(message) === undefined);
  const children = subagentRows(ordered);
  const end =
    delegation === undefined
      ? (params.before ?? all.length)
      : params.cursor === undefined
        ? all.length
        : childCursorPosition(params.cursor, delegation.delegationId);
  if (end > all.length)
    throw refuse(
      'invalid_argument',
      'The position is past the transcript end.',
    );
  const start = Math.max(0, end - WALKED_PAGE_SIZE);
  const messages = withSubagentRows(all.slice(start, end), children);
  const attach = await turnAuthorsOf(messages, turns, transcript.authors);
  const meter = revised ? withMeters(rows) : undefined;
  const { latestCompaction } = transcript.snapshot;
  return {
    messages: messages.map((message) =>
      meter === undefined ? attach(message) : meter(attach(message)),
    ),
    ...(start > 0
      ? delegation === undefined
        ? { before: start }
        : { cursor: childCursor(delegation.delegationId, start) }
      : {}),
    totalMessages: all.length,
    transcriptRevision: revision,
    ...(revised && latestCompaction !== undefined ? { latestCompaction } : {}),
  };
}

async function servePage(
  open: OpenTranscript,
  params: Params,
  signal?: AbortSignal,
): Promise<Result> {
  const delegation =
    params.target?.kind === 'delegation' ? params.target : undefined;
  const unsupported = unservedFields(
    params,
    (
      [
        ...(delegation === undefined ? (['cursor'] as const) : []),
        'view',
        'turnId',
      ] as const
    ).filter((name) => params[name] !== undefined),
  );
  if (unsupported.length > 0) throw unserved(unsupported);
  const before =
    delegation === undefined
      ? params.before
      : params.cursor === undefined
        ? undefined
        : childCursorPosition(params.cursor, delegation.delegationId);
  const asked =
    before === undefined
      ? undefined
      : {
          offset: Math.max(0, before - CORE_MAX_READ),
          limit: Math.max(1, Math.min(CORE_MAX_READ, before)),
        };
  const transcript = await opened(
    open,
    signal,
    asked ?? { limit: CORE_MAX_READ },
  );
  if (transcript.chained === true)
    return walkedPage(transcript, params, delegation, signal);
  const { snapshot } = transcript;
  const { historyCount } = snapshot;
  if (historyCount === undefined)
    throw refuse('internal', 'The transcript history was not counted.');
  const end = before ?? historyCount;
  if (end > historyCount)
    return servePage(
      open,
      { ...params, before: undefined, cursor: undefined },
      signal,
    );
  const openRows = outstandingRowIds(snapshot.turns ?? [], snapshot.messages);
  const window = {
    ...snapshot,
    messages:
      end === 0
        ? []
        : before === undefined
          ? snapshot.messages
          : snapshot.messages.filter((row) => !openRows.has(row.id)),
  };
  const { start, first } = pageStart(snapshot, openRows, asked?.offset, end);
  const { ordered, turns, rows } = projected(
    transcript,
    [window],
    snapshot.historyIncomplete === true,
    (row) =>
      row.taskId !== undefined ||
      openRows.has(row.id) ||
      (first !== undefined && compareMessages(row, first) >= 0),
  );
  const revised = params.revision === CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION;
  const messages = withSubagentRows(
    ordered.filter((message) => parentOf(message) === undefined),
    subagentRows(ordered),
  );
  const attach = await turnAuthorsOf(messages, turns, transcript.authors);
  const meter = revised ? withMeters(rows) : undefined;
  return {
    messages: messages.map((message) =>
      meter === undefined ? attach(message) : meter(attach(message)),
    ),
    ...(start > 0
      ? delegation === undefined
        ? { before: start }
        : { cursor: childCursor(delegation.delegationId, start) }
      : {}),
    totalMessages: historyCount,
    transcriptRevision: transcript.revision,
    ...(revised && snapshot.latestCompaction !== undefined
      ? { latestCompaction: snapshot.latestCompaction }
      : {}),
  };
}

async function* eachRow(
  rows: readonly PersistedChatMessage[],
): AsyncGenerator<PersistedChatMessage> {
  yield* rows;
}

async function serveSearch(
  open: OpenTranscript,
  params: SearchParams,
  signal?: AbortSignal,
): Promise<SearchResult> {
  const { ordered } = await transcriptRows(await opened(open, signal), signal);
  const reachable = withSubagentRows(
    ordered.filter((message) => parentOf(message) === undefined),
    subagentRows(ordered),
  );
  const found = await searchTranscriptMessages(
    eachRow(
      reachable.flatMap((message) =>
        isPersistedChatMessage(message) ? [message] : [],
      ),
    ),
    params.query,
    signal,
  );
  const rootOf = renderRoots(reachable);
  return {
    totalCount: found.totalCount,
    matches: found.matches.map((match) => {
      const root = rootOf(match.renderMessageId ?? match.messageId);
      return {
        messageId: match.messageId,
        turnId: match.turnId,
        count: match.count,
        ...(root === match.messageId ? {} : { renderMessageId: root }),
      };
    }),
  };
}

function renderRoots(rows: readonly Message[]): (id: string) => string {
  const spawnRow = new Map<string, string>();
  for (const message of rows)
    for (const block of message.blocks) {
      const toolUseId = field(block, 'toolUseId');
      if (field(block, 'type') === 'tool_use' && toolUseId !== undefined)
        spawnRow.set(toolUseId, message.id);
    }
  const parentRow = new Map<string, string>();
  for (const message of rows) {
    const spawn = parentOf(message);
    const parent = spawn === undefined ? undefined : spawnRow.get(spawn);
    if (parent !== undefined && parent !== message.id)
      parentRow.set(message.id, parent);
  }
  return (id) => {
    let root = id;
    for (let depth = 0; depth <= AGENT_TASK_MAX_DEPTH; depth += 1) {
      const parent = parentRow.get(root);
      if (parent === undefined) return root;
      root = parent;
    }
    return root;
  };
}

async function transcriptRow(
  open: OpenTranscript,
  params: WebCoreContentParams | WebCoreBlocksParams,
  method: 'core.chat.content.read' | 'core.chat.transcript.blocks.page',
  signal: AbortSignal | undefined,
): Promise<{ readonly message: Message; readonly revision: number }> {
  const unsupported = unservedFields(params);
  if (unsupported.length > 0) throw unserved(unsupported);
  const { ordered, revision } = await transcriptRows(
    await opened(open, signal),
    signal,
  );
  const message = ordered.find((each) => each.id === params.messageId);
  if (message === undefined)
    throw refuse('not_found', 'The transcript message was not found.', {
      code: `${method}.notFound`,
    });
  return { message, revision };
}

async function serveContent(
  open: OpenTranscript,
  params: WebCoreContentParams,
  signal?: AbortSignal,
): Promise<ContentResult> {
  if (params.turnRecords !== undefined) throw unserved(['turnRecords']);
  const { message } = await transcriptRow(
    open,
    params,
    'core.chat.content.read',
    signal,
  );
  const body =
    params.fieldSource === 'logical'
      ? inlineBodyField(message.blocks[params.blockOrdinal], params.field)
      : undefined;
  if (body === undefined)
    throw refuse(
      'not_found',
      'The transcript field has no stored body for this row.',
      { code: 'core.chat.content.read.notFound' },
    );
  return inlineBodyRange(body, params.offset, params.limit);
}

async function serveBlocks(
  open: OpenTranscript,
  params: WebCoreBlocksParams,
  signal?: AbortSignal,
): Promise<BlocksResult> {
  const { message, revision } = await transcriptRow(
    open,
    params,
    'core.chat.transcript.blocks.page',
    signal,
  );
  const binding: BlocksCursorBinding = {
    chatId: params.scope.chatId,
    messageId: message.id,
    projection: params.projection === 'bounded-v1' ? 'bounded' : 'raw',
    blocks: message.blocks,
  };
  const input = {
    binding,
    first:
      params.cursor === undefined
        ? (params.firstBlockOrdinal ?? 0)
        : blocksCursorOrdinal(params.cursor, binding),
    limit: params.limit,
    transcriptRevision: revision,
  };
  return params.projection === 'bounded-v1'
    ? boundedBlocksPage(input)
    : rawBlocksPage(input);
}

function servedScope(session: WebCoreSession, scope: Params['scope']): void {
  const refusal = unservedScope(session, scope, SCOPE_FIELDS);
  if (refusal) throw refusal;
}

const page = async (
  source: WebCoreTranscriptSource,
  session: WebCoreSession,
  params: Params,
): Promise<Result> => {
  servedScope(session, params.scope);
  return servePage(
    (window) => source.open(session, params.scope, params.target, window),
    params,
  );
};

const content = async (
  source: WebCoreTranscriptSource,
  session: WebCoreSession,
  params: WebCoreContentParams,
): Promise<ContentResult> => {
  servedScope(session, params.scope);
  return serveContent(
    () => source.open(session, params.scope, params.target),
    params,
  );
};

const blocks = async (
  source: WebCoreTranscriptSource,
  session: WebCoreSession,
  params: WebCoreBlocksParams,
): Promise<BlocksResult> => {
  servedScope(session, params.scope);
  return serveBlocks(
    () => source.open(session, params.scope, params.target),
    params,
  );
};

const search = async (
  source: WebCoreTranscriptSource,
  session: WebCoreSession,
  params: SearchParams,
): Promise<SearchResult> => {
  servedScope(session, params.scope);
  return serveSearch(
    () => source.open(session, params.scope, params.target),
    params,
  );
};

export const WEB_CORE_TRANSCRIPT_HANDLERS = { page, content, blocks, search };

async function openCloudTranscript(
  viewer: ChatViewer,
  scope: Params['scope'],
  target?: Params['target'],
  window?: HistoryWindow,
): Promise<OpenedTranscript | null> {
  const [{ chatInScope, revisionOf, translated }, conversations, routes] =
    await Promise.all([
      import('@/lib/web-core/chat'),
      import('@/lib/cloud/cloud-conversation-service'),
      import('@/lib/cloud/conversation-route-error'),
    ]);
  const parent = await chatInScope(viewer, scope, scope.chatId, 'VIEW');
  const chat =
    target?.kind === 'delegation'
      ? await delegateChat(viewer, parent, target.delegationId)
      : parent.chat;
  if (chat.protocolVersion !== 2) return null;
  const failed = (error: unknown): Promise<never> =>
    translated(error, false, routes.conversationRouteError);
  const {
    snapshot,
    toolActivity,
    keptSettingsWarnings,
    latestCompaction,
    chained,
  } = await conversations
    .loadOwnedConversationSnapshot(
      chat,
      window === undefined ? {} : { ...window, positional: true },
    )
    .catch(failed);
  return {
    ...(chained === true ? { chained } : {}),
    snapshot: {
      ...snapshot,
      toolActivity,
      keptSettingsWarnings,
      ...(latestCompaction === undefined ? {} : { latestCompaction }),
    },
    revision: revisionOf(snapshot.stateVersion),
    older: (historyCursor) =>
      conversations
        .loadOwnedConversation(chat, { cursor: historyCursor })
        .catch(failed),
    authors: async (ids) =>
      (
        await import('@/lib/cloud/cloud-chat-turn-authors')
      ).getCloudChatTurnAuthors(chat.chatId, ids),
  };
}

async function delegateChat(
  viewer: ChatViewer,
  parent: Awaited<ReturnType<typeof import('@/lib/web-core/chat').chatInScope>>,
  delegationId: string,
): Promise<
  Awaited<ReturnType<typeof import('@/lib/web-core/chat').chatInScope>>['chat']
> {
  const notFound = (): WebCoreError =>
    refuse('not_found', 'The delegation was not found.');
  if (!parent.actor.isOwner) throw notFound();
  const [{ findDelegateChatExternalId }, { resolveCloudChatAccess }] =
    await Promise.all([
      import('@/lib/cloud/cloud-delegated-children'),
      import('@/lib/cloud/cloud-chat-access'),
    ]);
  const childId = await findDelegateChatExternalId(
    parent.chat.chatId,
    delegationId,
  );
  const child =
    childId === null
      ? null
      : await resolveCloudChatAccess(viewer.user, childId);
  if (child === null || !child.actor.isOwner) throw notFound();
  return child.chat;
}

const CLOUD_TRANSCRIPTS: WebCoreTranscriptSource = {
  open: openCloudTranscript,
};

function parsed<Schema extends z.ZodType>(
  schema: Schema,
  method: string,
  params: z.input<Schema>,
): z.output<Schema> {
  const result = schema.safeParse(params);
  if (!result.success)
    throw refuse('invalid_argument', `Invalid ${method} params.`);
  return result.data;
}

export interface TranscriptViewer extends ChatViewer {
  readonly user: ChatViewer['user'] & {
    readonly externalId: string;
    readonly isServiceAccount?: boolean;
  };
}

async function admitViewer(
  viewer: TranscriptViewer,
  definition: { readonly requiredGrants: readonly string[] },
  method: string,
): Promise<void> {
  const principalId = webCorePrincipalId(viewer.user);
  const { webCoreGrants } = await import('@/lib/web-core/manifest');
  const grants = principalId === null ? null : webCoreGrants(principalId);
  if (
    grants === null ||
    !definition.requiredGrants.every((grant) => grants.has(grant))
  )
    throw refuse('permission_denied', `Not allowed to call ${method}.`);
}

export const VIEWER_TRANSCRIPT_READS = {
  page: async (
    viewer: TranscriptViewer,
    params: z.input<typeof DEFINITION.params>,
    signal?: AbortSignal,
  ): Promise<Result> => {
    await admitViewer(viewer, DEFINITION, 'core.chat.transcript.page');
    const valid = parsed(
      DEFINITION.params,
      'core.chat.transcript.page',
      params,
    );
    return servePage(
      (window) =>
        openCloudTranscript(viewer, valid.scope, valid.target, window),
      valid,
      signal,
    );
  },
  content: async (
    viewer: TranscriptViewer,
    params: z.input<typeof CONTENT.params>,
    signal?: AbortSignal,
  ): Promise<ContentResult> => {
    await admitViewer(viewer, CONTENT, 'core.chat.content.read');
    const valid = parsed(CONTENT.params, 'core.chat.content.read', params);
    return serveContent(
      () => openCloudTranscript(viewer, valid.scope, valid.target),
      valid,
      signal,
    );
  },
  blocks: async (
    viewer: TranscriptViewer,
    params: z.input<typeof BLOCKS.params>,
    signal?: AbortSignal,
  ): Promise<BlocksResult> => {
    await admitViewer(viewer, BLOCKS, 'core.chat.transcript.blocks.page');
    const valid = parsed(
      BLOCKS.params,
      'core.chat.transcript.blocks.page',
      params,
    );
    return serveBlocks(
      () => openCloudTranscript(viewer, valid.scope, valid.target),
      valid,
      signal,
    );
  },
};

export const WEB_CORE_TRANSCRIPT_PAGE_DETAILS: readonly 'delegation'[] = [
  'delegation',
];

export const WEB_CORE_TRANSCRIPT_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.chat.transcript.page': defineWebCoreOperation(
    'core.chat.transcript.page',
    DEFINITION,
    ({ session, params }) => page(CLOUD_TRANSCRIPTS, session, params),
  ),
  'core.chat.content.read': defineWebCoreOperation(
    'core.chat.content.read',
    CONTENT,
    ({ session, params }) => content(CLOUD_TRANSCRIPTS, session, params),
  ),
  'core.chat.transcript.blocks.page': defineWebCoreOperation(
    'core.chat.transcript.blocks.page',
    BLOCKS,
    ({ session, params }) => blocks(CLOUD_TRANSCRIPTS, session, params),
  ),
  'core.chat.transcript.search': defineWebCoreOperation(
    'core.chat.transcript.search',
    SEARCH,
    ({ session, params }) => search(CLOUD_TRANSCRIPTS, session, params),
  ),
};
