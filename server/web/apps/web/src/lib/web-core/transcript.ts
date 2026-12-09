// ---------------------------------------------------------------------------
// Cloud chat transcripts over the web core (CAN-4157): `core.chat.transcript.page`.
//
// The primary transcript, read from the cloud v2 snapshot: the read the removed
// `GET /api/cloud/chats/[chatId]/conversation` served, now served only here.
// The catalog pages the primary transcript by position, and a cloud chat
// counts positions in Core's rows (REG-3112): `before` and `totalMessages`
// count Core's root rows by seq from the oldest, its queued and running
// turns' rows included, not the messages a page shows, so positions only
// append and each page is one
// snapshot read of its window. A delegation target reads the delegate's
// own chat (CAN-6492): the parent's owner pages it by an opaque cursor, the
// whole child chat rather than one run of it. The turn view and archives are
// not served. `core.chat.transcript.search` and the single-row reads walk the
// whole history by Core's cursor, which never leaves this host and is never
// compared with an event cursor.
// ---------------------------------------------------------------------------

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

/** The rows one Core read returns at most: agentic-core clamps `limit` to 100. */
const CORE_MAX_READ = 100;
/** The Core rows a page shows at least; the rest of its read finds a turn boundary. */
const PAGE_SIZE = CORE_MAX_READ / 2;
/** The newest messages a walked page returns (a chained chat), as the desktop transcript pages. */
const WALKED_PAGE_SIZE = 100;
/** History reads a whole-transcript walk (search, single-row reads) may make. */
const MAX_HISTORY_READS = 20;

/**
 * One durable tool event of the snapshot or a history page. `sourceKey` names
 * its turn: Codex restarts tool ids (`item_1`, ...) every turn.
 */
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

/** The fields of a cloud v2 snapshot or history page this projection reads. */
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
  /** Core's root rows, open turns' included; only the snapshot carries it. */
  readonly historyCount?: number;
  readonly toolActivity?: readonly ToolActivity[];
  /** The page's turns, which order the transcript (`orderConversationMessages`). */
  readonly turns?: readonly {
    readonly turnId: string;
    readonly status: string;
    readonly queueOrder: string;
    readonly historySegment?: number;
    readonly userMessageId?: string;
    /** The turn's answer, which may sit on a newer page than its prompt. */
    readonly assistantMessageId?: string | null;
    /** The send's request id, which REST's turn authors are keyed by. */
    readonly clientRequestId?: string | null;
    readonly startedAt?: string | null;
    readonly completedAt?: string | null;
    /** `task_notification` for a wake turn. */
    readonly origin?: string;
    readonly wake?: unknown;
  }[];
  /** Set when the session chain was cut at its bound: older rows are gone. */
  readonly historyIncomplete?: true;
  /** Core's kept-settings warnings (REG-3081 W12); only the snapshot carries them. */
  readonly keptSettingsWarnings?: readonly unknown[];
  /** The chat's latest compaction (CAN-6509); only the snapshot carries it. */
  readonly latestCompaction?: CoreChatLatestCompaction;
  /** The chat's agent tasks; only the snapshot carries them. */
  readonly tasks?: readonly Pick<
    AgentTaskRow,
    'taskId' | 'kind' | 'spawnToolCallId'
  >[];
}

/** A v2 chat's snapshot and a reader for its older history pages. */
export interface OpenedTranscript {
  readonly snapshot: TranscriptHistory;
  /** The snapshot's state version as the protocol revision. */
  readonly revision: number;
  readonly older: (historyCursor: string) => Promise<TranscriptHistory>;
  /** The chat's turn authors by request id; absent where none are kept. */
  readonly authors?: TurnAuthorLookup;
  /**
   * The chat spans more than one Core session (a rebuilt worktree): its
   * pages walk the whole history by Core's cursor, not by position.
   */
  readonly chained?: true;
}

/** A shared cloud chat's turn authors, as REST's turn-author read answers. */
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

/**
 * Sets each user message's turn author, as REST's bootstrap attaches them: one
 * read for the messages' turns, none when no user turn has a request id.
 */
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
  // One read: the service takes any count (REST's bootstrap passes every turn),
  // and a page holds at most PAGE_SIZE rows. Its failure fails the read, as
  // REST's bootstrap does.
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

/**
 * A snapshot's history window by position (REG-3112): `limit` rows from
 * `offset` counted from the oldest, or the newest `limit` without one.
 */
export interface HistoryWindow {
  readonly offset?: number;
  readonly limit: number;
}

export interface WebCoreTranscriptSource {
  /**
   * The chat's transcript, or null for a conversation v1 chat. Refuses
   * (typed) a chat the caller cannot view in `scope`. A delegation target
   * opens that delegate's own chat instead, for the scope chat's owner.
   * With `window`, the snapshot holds that history window and its
   * `historyCount`.
   */
  open(
    session: WebCoreSession,
    scope: Params['scope'],
    target?: Params['target'],
    window?: HistoryWindow,
  ): Promise<OpenedTranscript | null>;
}

/** Opens one chat's transcript: null for a conversation v1 chat. */
type OpenTranscript = (
  window?: HistoryWindow,
) => Promise<OpenedTranscript | null>;

const ROLES = {
  USER: 'user',
  ASSISTANT: 'assistant',
  SYSTEM: 'system',
} as const;

/**
 * Core stores text as a string or as an array of content parts; the parts'
 * text joins with blank lines, as the REST transcript's `parseCoreMessage`.
 */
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

/** A tool event's join key: its turn and its tool id within the turn. */
const toolKey = (sourceKey: string | undefined, toolCallId: string): string =>
  `${sourceKey ?? ''}\u0000${toolCallId}`;

/**
 * The join scope of an agent task's tools and rows: its task id. A task's
 * tool events carry no outer `sourceKey` (cloud-service pushes them as Core
 * sent them), so they never join by turn.
 */
const taskScope = (taskId: string): string => `\u0001task:${taskId}`;

function field(value: unknown, name: string): string | undefined {
  const read: unknown =
    typeof value === 'object' && value !== null
      ? Reflect.get(value, name)
      : undefined;
  return typeof read === 'string' ? read : undefined;
}

/** Core's ordered assistant blocks as transcript blocks, tools joined in. */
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

/**
 * A legacy assistant row (no ordered blocks): its turn's tools, each at its
 * call in Core's order with its result, then its text, as the cloud
 * projection keeps it (coreMessageToRemoteControlViews' tool-activity-then-text).
 */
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
    // Only a turn's own tools: a row without a turn joins none.
    return sourceKey !== undefined && key.startsWith(prefix) && toolName
      ? [{ type: 'tool_call', toolCallId: key.slice(prefix.length), toolName }]
      : [];
  });
  return [...assistantBlocks(calls, sourceKey, tools), ...text(row.content)];
}

/** The Claude tools whose call spawns a subagent card. */
const CLAUDE_SPAWN_TOOLS: ReadonlySet<string> = new Set(['Task', 'Agent']);

/** The pages' durable tool events, by turn (or task stream) and tool id. */
interface TranscriptTools {
  readonly byKey: ReadonlyMap<string, readonly ToolActivity[]>;
  /**
   * The spawn call of each subagent task whose rows the transcript nests:
   * a known subagent spawned by a Claude `Task` or `Agent` call (CAN-5976).
   */
  readonly spawnByTaskId: ReadonlyMap<string, string>;
}

/**
 * The rows the transcript shows: never tool rows (their calls and results
 * are blocks of the assistant row) or a wake turn's hidden anchor. An agent
 * task's assistant rows show as children of its spawn call when the task
 * nests; any other task row stays out.
 */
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
  // Their portable fields, as REST's parseCoreMessage reads them.
  const attachments =
    row.role === 'USER'
      ? coreUserMessageAttachments(row.attachments, row.additionalContext)
      : undefined;
  // A reply's artifacts, a deliverable's card among them, as REST builds them.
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

/**
 * The prompts of cancelled turns that never replied, as REST's presentation
 * marks them: a queued message the user deleted stays in Core under its
 * CANCELLED turn. A turn stopped mid-reply keeps its answer, so its prompt
 * stays unmarked.
 */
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

/** The timer's outcome for Core's turn end: a stopped turn reads cancelled, as REST's timer. */
const TIMER_OUTCOMES: Readonly<
  Record<string, 'completed' | 'failed' | 'cancelled'>
> = {
  COMPLETED: 'completed',
  FAILED: 'failed',
  INTERRUPTED: 'cancelled',
  CANCELLED: 'cancelled',
};

/** A turn's timer row, as REST's v2 presentation puts it after the turn's last row. */
function turnTimer(turn: Turn | undefined): Message[] {
  const outcome = turn === undefined ? undefined : TIMER_OUTCOMES[turn.status];
  // shortcut: a running turn's timer is left to the live stream, since an
  // upsert keeps a row in place and the timer moves as the turn's rows append.
  if (
    turn === undefined ||
    outcome === undefined ||
    turn.userMessageId === undefined ||
    (turn.origin === 'task_notification' && turn.wake !== undefined)
  )
    return [];
  const startedAt = Date.parse(turn.startedAt ?? '');
  const completedAt = Date.parse(turn.completedAt ?? '');
  // Core's timing is authoritative; a turn without it shows no timer.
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

/** A notice row, which the web renders as the REST transcript's notices by its id. */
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

/**
 * Each ordered row's transcript messages with what the REST v2 transcript
 * shows around it (CAN-6116): the history notices, a kept-settings warning
 * before its execution's first reply, and a turn's timer after its last row.
 */
function presented(
  rows: readonly Row[],
  turns: readonly Turn[],
  tools: TranscriptTools,
  cancelled: ReadonlySet<string>,
  history: {
    /** The whole history was read and its chain was cut. */
    readonly cut: boolean;
    readonly keptSettingsWarnings?: readonly unknown[];
  },
): Message[][] {
  const turnsById = new Map(turns.map((turn) => [turn.turnId, turn]));
  const own = rows.filter((row) => row.taskId === undefined);
  const ownIds = new Set(own.map((row) => row.id));
  // A turn whose answer is on a newer page ends there, with its timer.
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
  // As REST's toolActivityBySourceKey: an event without a turn of its own
  // joins the one turn whose row calls it (null: called under two turns).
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

/**
 * An assistant row's meter (revision 2, CAN-6509): the model, usage, cost and
 * source key REST's conversation wire carries for it, read as REST's
 * parseCoreMessage reads them. None for other rows, or a row with none.
 */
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
  // A field outside the wire's bounds drops the meter, never the page.
  return meter.success && Object.keys(meter.data).length > 0
    ? meter.data
    : undefined;
}

/** Puts each row's meter on the message shown for it (revision 2). */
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

/**
 * A snapshot's transcript messages by Core message id, in transcript order,
 * as `core.chat.transcript.page` serves them; a row the transcript hides (a
 * queued turn's, a tool row) maps to none.
 */
export function transcriptMessagesById(
  history: TranscriptHistory,
  options: { readonly meters?: boolean } = {},
): Map<string, Message[]> {
  const tools = toolsOf([history], history.tasks);
  const cancelled = cancelledPrompts(history.turns ?? [], history.messages);
  const rows = orderConversationMessages(history.turns ?? [], history.messages);
  const shown = presented(rows, history.turns ?? [], tools, cancelled, {
    // A snapshot with older pages doesn't hold the oldest row.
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

/** The newest rows of one subagent a page carries with its spawn call. */
const SUBAGENT_ROWS_PER_SPAWN = 200;

function parentOf(message: Message): string | undefined {
  return typeof message.parentToolUseId === 'string'
    ? message.parentToolUseId
    : undefined;
}

/** Each spawn call's subagent rows, in transcript order, newest kept. */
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

/** The page's rows, each followed by the rows of the subagents it spawned. */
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

/** The fields of a read this host does not serve, by name. */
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

/** A delegate's page cursor: the position, bound to its delegation. */
function childCursor(delegationId: string, before: number): string {
  return [CHILD_CURSOR_PREFIX, delegationId, String(before)].join(':');
}

/** The position a delegate's cursor names; refuses another delegation's. */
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

/** Refuses once the caller has given up, so a walk reads no further page. */
function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw refuse('cancelled', 'The transcript read was cancelled.');
}

/** The opened transcript, refusing a conversation v1 chat. */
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

/**
 * The pages' rows in the cloud transcript's own order and filter (its
 * orderedMessages): each answer after its prompt, a queued turn's messages
 * left to the queue, subagent rows included. `pages` run newest first, the
 * snapshot first, which has a turn's newest state. Only `shown` rows are
 * returned; the others still give the notices before a shown row.
 */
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

/**
 * The whole transcript, walked from the snapshot back to the first row by
 * Core's cursor: search, the single-row reads and a chained chat's pages.
 * `signal` stops the walk between history reads.
 */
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
  // Newest first while walking; each page's rows stay in transcript order.
  const pages: TranscriptHistory[] = [snapshot];
  let cursor = snapshot.hasMoreHistory ? snapshot.historyCursor : null;
  while (cursor !== null) {
    checkCancelled(signal);
    // shortcut: search, single-row reads and a chained chat's pages still walk the whole history, so they keep the read cap; serve them positionally when they need longer chats (REG-3154 for chained ones).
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

/**
 * Where a page over Core's window ending at `end` starts (REG-3112): the
 * newest turn boundary that leaves it at least PAGE_SIZE positions, so a
 * turn, with a prompt queued inside it, lands whole on one page, as each
 * page is ordered on its own. The window starts at `offset`, or for the
 * newest page as far back as the rows Core returned reach. A position counts
 * the window's own rows and every open row before them; an open row older
 * than the window only moves the start later, so the next page repeats a
 * row rather than losing one.
 */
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
  // A window shorter than asked would leave its newest rows on no page.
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
  // The earliest turn from each row on; a row of no turn bounds nothing.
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
  // shortcut: with no clean turn boundary in the window's slack (a turn, or the prompt queued inside it, more than CORE_MAX_READ - PAGE_SIZE rows long, or a run of turns each queued while the one before ran, of any length) the page splits inside it and each page orders its part; read further back or page by turn when such runs are common.
  const first = own[cut];
  return first === undefined
    ? {
        start: end - PAGE_SIZE,
        first: own.find((row, index) => at(row, index) >= end - PAGE_SIZE),
      }
    : { start: at(first, cut), first };
}

/**
 * A chained chat's page (REG-3154 pages it by position): the whole history
 * walked, positions counting the projected messages.
 */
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
  // Positions count the chat's own rows: a subagent's rows ride with the row
  // of the call that spawned it, so a page always shows that call (CAN-5976).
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
  // One snapshot read: the newest rows, or the window just before `before`,
  // each reaching CORE_MAX_READ - PAGE_SIZE rows further back for a turn boundary.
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
  // Positions are Core's root rows by seq, the open turns' included, so they
  // only append: a window holds no open row, and only the newest page shows
  // them (a finished one shows again on its older page, merged by id).
  const end = before ?? historyCount;
  // A position past the end (a cursor from before positional pages) reads
  // the newest page instead, so Load older is never stuck refusing.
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
  // The rows before `first` are the older page's: projected, not shown.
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
  // A subagent's rows ride with the row of the call that spawned it, so a
  // page always shows that call (CAN-5976).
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

/**
 * Find in chat over the whole primary transcript (CAN-6175 R12): every row a
 * page could carry, counted as the desktop counts its own chats.
 */
async function serveSearch(
  open: OpenTranscript,
  params: SearchParams,
  signal?: AbortSignal,
): Promise<SearchResult> {
  const { ordered } = await transcriptRows(await opened(open, signal), signal);
  // Only rows a page can show: the chat's own, each followed by the newest
  // subagent rows its spawn calls carry, as servePage pages them.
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
  // A subagent row renders inside its spawn call's row, nested as deep as its
  // spawns: credit its matches to the top-level row a page shows it in.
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

/** Each row's top-level row: itself, or the row its subagent nests under. */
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

/** One row of the transcript by its message id, any row a page carries. */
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
  const { message } = await transcriptRow(
    open,
    params,
    'core.chat.content.read',
    signal,
  );
  // Core keeps no body apart from its row: only a logical read finds one.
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

/** Refuses a scope selector this host does not serve. */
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

/**
 * A cloud chat's transcript as `viewer` may view it in `scope`, with every
 * failure typed: the cloud conversation reads.
 */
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

/**
 * The delegate's own chat, for a delegation the scope chat started: only its
 * owner reads it (security addendum, section 7), as only the owner reads,
 * stops or messages a chat's delegates. Not found for anyone else, or for a
 * delegation the chat didn't start, revealing nothing either way.
 */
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

/** Validates `params` as the dispatcher does before a handler runs. */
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

/** A caller outside a connection, with what its principal is derived from. */
export interface TranscriptViewer extends ChatViewer {
  readonly user: ChatViewer['user'] & {
    readonly externalId: string;
    readonly isServiceAccount?: boolean;
  };
}

/**
 * The dispatcher's grant gate (`servedWebCoreOperation`) for a caller
 * without a session: its principal's grants must reach the operation's.
 * The transcript operations define no `available` predicate, so that gate
 * has nothing to add here.
 */
async function admitViewer(
  viewer: TranscriptViewer,
  definition: { readonly requiredGrants: readonly string[] },
  method: string,
): Promise<void> {
  const principalId = webCorePrincipalId(viewer.user);
  // Lazily: the manifest lists these operations, so it imports this module.
  const { webCoreGrants } = await import('@/lib/web-core/manifest');
  const grants = principalId === null ? null : webCoreGrants(principalId);
  if (
    grants === null ||
    !definition.requiredGrants.every((grant) => grants.has(grant))
  )
    throw refuse('permission_denied', `Not allowed to call ${method}.`);
}

/**
 * The transcript reads, for a trusted server caller acting as `viewer`
 * without a connection (CAN-6309: a cloud chat's agent actions, whose host
 * holds the chat's API user, not a web core session). They are the
 * operations' own reads behind the dispatcher's grant gate, with the same
 * validation, access check and typed refusals; the caller supplies a scope
 * it already authorized. `signal` stops a read between history pages
 * (`cancelled`).
 */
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

/**
 * The transcript targets `core.chat.transcript.page` serves beyond a chat's
 * own pages, listed as its manifest `details` (CAN-7027): a delegate's chat,
 * for its parent chat's owner (CAN-6492). A desktop reads a cloud chat's
 * delegate pages only from a web core that lists `delegation`.
 */
export const WEB_CORE_TRANSCRIPT_PAGE_DETAILS: readonly 'delegation'[] = [
  'delegation',
];

/**
 * No `available` gate, as for every chat read: the connection route serves
 * the whole web core behind the cloud surface gate (`cloudRoute`), and these
 * reads add no surface beyond the chat transcript that gate already opens.
 */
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
