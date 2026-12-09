// ---------------------------------------------------------------------------
// `core.cost.scope.get` and `core.cost.chat.get` for a cloud task (CAN-6180).
//
// A cloud chat is billed per Core message: `syncChatUsage` writes one USAGE
// ledger row for each priced message, with the chat, the model, Core's USD
// price and (since CAN-6180) its token counts in the row's metadata. A task
// is its owner chat plus the tab chats that name it, as `core.chat.task.list`
// reads it. Every figure here is Core's reported price and billed to AI
// Credits; nothing is estimated. Cloud workflow runs are billed separately
// and stay out of these reads.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_QUERY_DEFINITIONS,
  type CostChatRequestSchema,
  type CostScopeRequestSchema,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  WebCoreError,
} from '@/lib/web-core/operations';

type ScopeView = z.input<
  (typeof CORE_QUERY_DEFINITIONS)['core.cost.scope.get']['result']
>;
type ChatView = z.input<
  (typeof CORE_QUERY_DEFINITIONS)['core.cost.chat.get']['result']
>;
type ChatRow = ScopeView['chats'][number];
type Totals = ScopeView['totals'];
type TaskChat = CloudWorkspaceSummary['chats'][number];

/** One priced debit, as its USAGE ledger row records it. */
export interface CloudChatUsageRow {
  /** The Core agent session the debit was billed to. */
  readonly sessionId: string;
  readonly costUsd: number;
  readonly model: string | null;
  readonly tokens: {
    readonly input?: number;
    readonly output?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
    readonly reasoning?: number;
  };
  readonly createdAt: Date;
  /** True for a turn the LLM proxy billed (`llm_proxy_usage`). */
  readonly proxy?: boolean;
}

/** A delegated child chat's Core session and the session that started it. */
export interface DelegatedSession {
  readonly chatId: string;
  readonly sessionId: string;
  readonly parentSessionId: string;
}

/** Deeper than any delegation tree Core allows; a guard against a cycle. */
const MAX_DELEGATION_DEPTH = 16;

/** The cloud reads these handlers use; injectable for tests. */
export interface WebCoreCostReads {
  /** The caller's visible projects, as `core.workspace.list` reads them. */
  readonly listWorkspaces: (
    userId: number,
  ) => Promise<readonly CloudWorkspaceSummary[]>;
  /** Each chat's Core agent sessions: its current one and earlier ones. */
  readonly sessions: (
    chats: readonly TaskChat[],
  ) => Promise<ReadonlyMap<string, string>>;
  /**
   * The delegated child chats these sessions started in this project: each
   * child's current Core session and the session that started it.
   */
  readonly delegates: (
    projectId: string,
    parentSessionIds: readonly string[],
  ) => Promise<readonly DelegatedSession[]>;
  /** The Core sessions these chats used before a rebuild or continue. */
  readonly earlierSessions: (
    chatIds: readonly string[],
  ) => Promise<readonly { chatId: string; sessionId: string }[]>;
  /**
   * When LLM proxy debits began recording their Core session here: the
   * earliest proxy debit that carries one, or null before the first.
   */
  readonly stampingSince: () => Promise<Date | null>;
  /** The USAGE debits billed to these Core sessions, oldest first. */
  readonly usage: (
    sessionIds: readonly string[],
  ) => Promise<readonly CloudChatUsageRow[]>;
}

/** Reads a finite, non-negative number from ledger metadata, or nothing. */
function amount(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : undefined;
}

function count(value: unknown): number | undefined {
  const parsed = amount(value);
  return parsed === undefined ? undefined : Math.floor(parsed);
}

export interface LedgerUsageRecord {
  readonly id: number;
  readonly usage_request_id: string | null;
  readonly session_id: string;
  readonly reason: string;
  readonly metadata: unknown;
  readonly created_at: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A proxy debit's input tokens without its cached ones. Responses usage
 * counts cached input inside input_tokens, as the proxy records it;
 * Anthropic's counts them apart.
 */
function uncachedInput(metadata: Record<string, unknown>): number | undefined {
  const input = count(metadata.inputTokens);
  if (input === undefined || metadata.wireApi !== 'responses') return input;
  return Math.max(0, input - (count(metadata.cacheReadInputTokens) ?? 0));
}

/**
 * A Core-priced message's input tokens without its cached ones. Core reports
 * usage as the AI SDK does: input includes cache reads and writes.
 */
function uncachedCoreInput(
  tokens: Record<string, unknown>,
): number | undefined {
  const input = count(tokens.input);
  if (input === undefined) return undefined;
  return Math.max(
    0,
    input - (count(tokens.cacheRead) ?? 0) - (count(tokens.cacheWrite) ?? 0),
  );
}

/**
 * A debit of either cloud chat billing path. `syncChatUsage` bills a
 * message Core priced (`cloud_chat_usage`); the LLM proxy bills a Cowork
 * harness turn as the gateway reports it (`llm_proxy_usage`). Core marks a
 * proxy-billed message and `syncChatUsage` skips it, so the two never bill
 * the same message.
 */
function toUsageRow(record: LedgerUsageRecord): CloudChatUsageRow | null {
  const metadata = isRecord(record.metadata) ? record.metadata : {};
  const proxy = record.reason === LLM_PROXY_USAGE_REASON;
  const costUsd = amount(proxy ? metadata.gatewayCostUsd : metadata.costUsd);
  if (costUsd === undefined) return null;
  const tokens = isRecord(metadata.tokens) ? metadata.tokens : {};
  const model = proxy ? metadata.modelVersion : metadata.model;
  return {
    sessionId: record.session_id,
    costUsd,
    model: typeof model === 'string' ? model : null,
    tokens: proxy
      ? {
          input: uncachedInput(metadata),
          output: count(metadata.outputTokens),
          cacheRead: count(metadata.cacheReadInputTokens),
          cacheWrite: count(metadata.cacheCreationInputTokens),
        }
      : {
          input: uncachedCoreInput(tokens),
          output: count(tokens.output),
          cacheRead: count(tokens.cacheRead),
          cacheWrite: count(tokens.cacheWrite),
          reasoning: count(tokens.reasoning),
        },
    createdAt: record.created_at,
    ...(proxy ? { proxy: true } : {}),
  };
}

const CLOUD_CHAT_USAGE_REASON = 'cloud_chat_usage';
const LLM_PROXY_USAGE_REASON = 'llm_proxy_usage';

/** A split debit's legs share the base key `debitWithOrgFallback` suffixes. */
const SPLIT_LEG_SUFFIX = /:(user|org:[0-9]+)$/;

/**
 * One usage row per logical debit, oldest first. A split debit writes a
 * personal leg and an organization leg (`:user`, `:org:<id>`), each with
 * the whole message's metadata, so only its first leg is counted.
 */
export function toUsageRows(
  records: readonly LedgerUsageRecord[],
): CloudChatUsageRow[] {
  const seen = new Set<string>();
  const rows: CloudChatUsageRow[] = [];
  for (const record of [...records].sort((left, right) => left.id - right.id)) {
    const key = (record.usage_request_id ?? `id:${record.id}`).replace(
      SPLIT_LEG_SUFFIX,
      '',
    );
    if (seen.has(key)) continue;
    seen.add(key);
    const row = toUsageRow(record);
    if (row) rows.push(row);
  }
  return rows.sort(
    (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
  );
}

const DEFAULT_READS: WebCoreCostReads = {
  // Loaded lazily: the cloud services bring the persistence layer.
  listWorkspaces: async (userId) =>
    (await import('@/lib/cloud/cloud-service')).listWorkspaces(userId),
  sessions: async (chats) => {
    const owner = new Map<string, string>();
    for (const chat of chats)
      owner.set(chat.coreAgentSessionId, chat.externalId);
    if (chats.length === 0) return owner;
    const { prisma } = await import('@/lib/prisma');
    // A chat keeps its earlier Core sessions after a rebuild or continue.
    const earlier = await prisma.cloudChatCoreSession.findMany({
      where: {
        chat: { externalId: { in: chats.map((chat) => chat.externalId) } },
      },
      select: {
        coreAgentSessionId: true,
        chat: { select: { externalId: true } },
      },
    });
    for (const link of earlier)
      if (!owner.has(link.coreAgentSessionId))
        owner.set(link.coreAgentSessionId, link.chat.externalId);
    return owner;
  },
  delegates: async (projectId, parentSessionIds) => {
    if (parentSessionIds.length === 0) return [];
    const { prisma } = await import('@/lib/prisma');
    // Delegated child rows are left out of the project listing.
    const children = await prisma.cloudChat.findMany({
      where: {
        delegationClaimedAt: { not: null },
        delegationParentCoreSessionId: { in: [...parentSessionIds] },
        workspace: { externalId: projectId },
      },
      select: {
        externalId: true,
        coreAgentSessionId: true,
        delegationParentCoreSessionId: true,
      },
    });
    return children.flatMap((child) =>
      child.delegationParentCoreSessionId === null ||
      child.coreAgentSessionId === ''
        ? []
        : [
            {
              chatId: child.externalId,
              sessionId: child.coreAgentSessionId,
              parentSessionId: child.delegationParentCoreSessionId,
            },
          ],
    );
  },
  earlierSessions: async (chatIds) => {
    if (chatIds.length === 0) return [];
    const { prisma } = await import('@/lib/prisma');
    const links = await prisma.cloudChatCoreSession.findMany({
      where: { chat: { externalId: { in: [...chatIds] } } },
      select: {
        coreAgentSessionId: true,
        chat: { select: { externalId: true } },
      },
    });
    return links.map((link) => ({
      chatId: link.chat.externalId,
      sessionId: link.coreAgentSessionId,
    }));
  },
  stampingSince: async () => {
    // Once a stamped debit exists the answer never changes, so it is read
    // once per process. Served by ai_credit_ledger_entries_cloud_chat_session_idx.
    if (stampingStart !== null) return stampingStart;
    const { prisma } = await import('@/lib/prisma');
    const [first] = await prisma.$queryRaw<{ first: Date | null }[]>`
      SELECT MIN(created_at) AS first
      FROM ai_credit_ledger_entries
      WHERE reason IN (${LLM_PROXY_USAGE_REASON})
        AND metadata->>'coreAgentSessionId' IS NOT NULL
    `;
    stampingStart = first?.first ?? null;
    return stampingStart;
  },
  usage: async (sessionIds) => {
    if (sessionIds.length === 0) return [];
    const [{ prisma }, { Prisma }] = await Promise.all([
      import('@/lib/prisma'),
      import('../../../generated/client'),
    ]);
    // Served by ai_credit_ledger_entries_cloud_chat_session_idx.
    const records = await prisma.$queryRaw<LedgerUsageRecord[]>`
      SELECT id, usage_request_id, metadata->>'coreAgentSessionId' AS session_id,
        reason, metadata, created_at
      FROM ai_credit_ledger_entries
      WHERE reason IN (${CLOUD_CHAT_USAGE_REASON}, ${LLM_PROXY_USAGE_REASON})
        AND transaction_type = 'USAGE'
        AND metadata->>'coreAgentSessionId' IN (${Prisma.join([...sessionIds])})
    `;
    return toUsageRows(records);
  },
};

function emptyTotals(): Totals {
  return {
    usd: 0,
    bySource: {
      chat: 0,
      pipeline: 0,
      subagents: 0,
      delegations: 0,
      background: 0,
    },
    byBilling: {
      subscription: 0,
      ai_credits: 0,
      account_proxy: 0,
      api_key: 0,
      org_gateway: 0,
      local: 0,
      unknown: 0,
    },
    tokens: {
      input: 0,
      output: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
    },
    notPricedCount: 0,
    hasEstimate: false,
  };
}

/** Cloud chat work is chat work billed to AI Credits, priced by Core. */
function addUsage(totals: Totals, row: CloudChatUsageRow): Totals {
  return {
    ...totals,
    usd: totals.usd + row.costUsd,
    bySource: { ...totals.bySource, chat: totals.bySource.chat + row.costUsd },
    byBilling: {
      ...totals.byBilling,
      ai_credits: totals.byBilling.ai_credits + row.costUsd,
    },
    tokens: {
      input: totals.tokens.input + (row.tokens.input ?? 0),
      output: totals.tokens.output + (row.tokens.output ?? 0),
      cacheReadInputTokens:
        totals.tokens.cacheReadInputTokens + (row.tokens.cacheRead ?? 0),
      cacheCreationInputTokens:
        totals.tokens.cacheCreationInputTokens + (row.tokens.cacheWrite ?? 0),
      reasoningOutputTokens:
        totals.tokens.reasoningOutputTokens + (row.tokens.reasoning ?? 0),
    },
  };
}

function notFound(message: string): WebCoreError {
  return new WebCoreError({
    kind: 'not_found',
    code: 'core.cost.notFound',
    message,
    details: { reason: 'NOT_FOUND' },
    retry: { kind: 'never' },
  });
}

/** The task's chats, or a refusal when the caller cannot read the task. */
async function readTask(
  session: WebCoreSession,
  scope: z.output<typeof CostScopeRequestSchema>['scope'],
  reads: WebCoreCostReads,
): Promise<{ chats: readonly TaskChat[] }> {
  // A retained (archived) cloud task is not served yet.
  if (scope.kind !== 'entry') throw notFound('This cost scope was not found.');
  const projectId = scope.projectId.toLowerCase();
  const taskId = scope.worktreeId.toLowerCase();
  const workspace = (await reads.listWorkspaces(session.user.id)).find(
    (row) => row.externalId === projectId,
  );
  const chats = (workspace?.chats ?? []).filter(
    (chat) => chat.externalId === taskId || chat.taskChatExternalId === taskId,
  );
  // A task is a root chat. A foreign or unknown task, or a tab chat's id,
  // reads as missing, as the chat reads answer it.
  if (
    !chats.some(
      (chat) => chat.externalId === taskId && chat.taskChatExternalId === null,
    )
  )
    throw notFound('This cost scope was not found.');
  return { chats };
}

/**
 * Each Core session billed to the task, with the task chat it counts for:
 * the chats' own sessions and, through every level of delegation, the
 * sessions of the delegated child chats they started, which count for the
 * chat that started the tree.
 */
async function taskSessions(
  projectId: string,
  chats: readonly TaskChat[],
  reads: WebCoreCostReads,
): Promise<ReadonlyMap<string, string>> {
  const owner = new Map(await reads.sessions(chats));
  let frontier = [...owner.keys()];
  for (
    let depth = 0;
    depth < MAX_DELEGATION_DEPTH && frontier.length > 0;
    depth += 1
  ) {
    const next: string[] = [];
    const counted = (sessionId: string, chatId: string): void => {
      if (owner.has(sessionId)) return;
      owner.set(sessionId, chatId);
      next.push(sessionId);
    };
    const rootOf = new Map<string, string>();
    for (const child of await reads.delegates(projectId, frontier)) {
      const chatId = owner.get(child.parentSessionId);
      if (chatId === undefined) continue;
      rootOf.set(child.chatId, chatId);
      counted(child.sessionId, chatId);
    }
    // A continued delegate keeps its earlier sessions, as a task chat does.
    for (const link of await reads.earlierSessions([...rootOf.keys()])) {
      const chatId = rootOf.get(link.chatId);
      if (chatId !== undefined) counted(link.sessionId, chatId);
    }
    frontier = next;
  }
  return owner;
}

let stampingStart: Date | null = null;

/**
 * The day each chat's cost is observed from, for the chats whose history may
 * be partial (CAN-6668). LLM proxy debits only record their Core session since
 * #9190, so proxy turns a chat had before that can't be tied to it. A chat
 * created after stamping began is whole; any older chat, or every chat when
 * the start can't be read, reads "since" its first counted proxy turn, else
 * the day stamping began, else today. Nothing is estimated: a Cowork key's
 * running total can't prove an older chat whole, since it also keeps
 * never-billed estimates and restarts at zero when an expired key is re-minted.
 */
async function partialChats(
  chats: readonly TaskChat[],
  owner: ReadonlyMap<string, string>,
  usage: readonly CloudChatUsageRow[],
  reads: WebCoreCostReads,
): Promise<Map<string, string>> {
  const owning = new Set(owner.values());
  const stamping = await reads.stampingSince().catch(() => null);
  const since = new Map<string, string>();
  for (const chat of chats) {
    if (!owning.has(chat.externalId)) continue;
    if (stamping !== null && chat.createdAtMs >= stamping.getTime()) continue;
    const first = usage.find(
      (row) => row.proxy && owner.get(row.sessionId) === chat.externalId,
    );
    const day = first?.createdAt ?? stamping ?? new Date();
    since.set(chat.externalId, day.toISOString().slice(0, 10));
  }
  return since;
}

function chatRow(
  chat: TaskChat,
  rows: readonly CloudChatUsageRow[],
  coverageStart?: string,
): ChatRow | null {
  if (rows.length === 0 && coverageStart === undefined) return null;
  if (rows.length === 0)
    return {
      chatId: chat.externalId,
      label: chat.title ?? '',
      state: 'open',
      totals: emptyTotals(),
      turnCount: 0,
      lastActivityAt: new Date(chat.createdAtMs).toISOString(),
      running: false,
      models: [],
      coverageStart,
    };
  const totals = rows.reduce(addUsage, emptyTotals());
  const models = [
    ...new Set(rows.flatMap((row) => (row.model ? [row.model] : []))),
  ];
  return {
    chatId: chat.externalId,
    label: chat.title ?? '',
    state: 'open',
    totals,
    turnCount: rows.length,
    lastActivityAt: rows[rows.length - 1].createdAt.toISOString(),
    running: false,
    models,
    ...(coverageStart === undefined ? {} : { coverageStart }),
  };
}

export async function getWebCoreCostScope(
  session: WebCoreSession,
  params: z.output<typeof CostScopeRequestSchema>,
  reads: WebCoreCostReads = DEFAULT_READS,
): Promise<ScopeView> {
  const { chats } = await readTask(session, params.scope, reads);
  const owner = await taskSessions(
    params.scope.projectId.toLowerCase(),
    chats,
    reads,
  );
  const usage = (await reads.usage([...owner.keys()])).filter((row) =>
    owner.has(row.sessionId),
  );
  const byChat = new Map<string, CloudChatUsageRow[]>();
  for (const row of usage) {
    const chatId = owner.get(row.sessionId) ?? '';
    byChat.set(chatId, [...(byChat.get(chatId) ?? []), row]);
  }
  const since = await partialChats(chats, owner, usage, reads);
  const rows = chats.flatMap((chat) => {
    const row = chatRow(
      chat,
      byChat.get(chat.externalId) ?? [],
      since.get(chat.externalId),
    );
    return row ? [row] : [];
  });
  const latest = usage.at(-1)?.createdAt ?? null;
  const coverageStart = [...since.values()].sort().at(-1);
  return {
    scope: params.scope,
    updatedAt: latest ? latest.toISOString() : null,
    building: false,
    ...(coverageStart === undefined ? {} : { coverageStart }),
    // The ledger keeps every row; this is the longest window the view names.
    retentionDays: 90,
    totals: usage.reduce(addUsage, emptyTotals()),
    chats: rows,
    pipelineRuns: [],
    hasCodexEstimate: false,
  };
}

/**
 * The `detail` values core.cost.chat.get serves, as the manifest declares
 * them (CAN-6941). A cloud chat's breakdown needs the per-turn detail Core
 * keeps; until the ledger carries it, only the summary row is served.
 */
export const WEB_CORE_COST_CHAT_DETAILS: readonly ('summary' | 'full')[] = [
  'summary',
];

export async function getWebCoreCostChat(
  session: WebCoreSession,
  params: z.output<typeof CostChatRequestSchema>,
  reads: WebCoreCostReads = DEFAULT_READS,
): Promise<ChatView> {
  // An omitted detail means `full`.
  if (
    !WEB_CORE_COST_CHAT_DETAILS.includes(params.detail ?? 'full') ||
    params.subagentId !== undefined
  )
    throw new WebCoreError({
      kind: 'capability_unavailable',
      message: "A cloud chat's cost breakdown is not available yet.",
      retry: { kind: 'never' },
    });
  const { chats } = await readTask(session, params.scope, reads);
  const chatId = params.chatId.toLowerCase();
  const chat = chats.find((entry) => entry.externalId === chatId);
  if (!chat) throw notFound('This chat was not found in the cost scope.');
  const owner = await taskSessions(
    params.scope.projectId.toLowerCase(),
    [chat],
    reads,
  );
  const usage = (await reads.usage([...owner.keys()])).filter((row) =>
    owner.has(row.sessionId),
  );
  const since = await partialChats([chat], owner, usage, reads);
  const row = chatRow(chat, usage, since.get(chat.externalId));
  return {
    kind: 'summary',
    chat: row ?? {
      chatId: chat.externalId,
      label: chat.title ?? '',
      state: 'open',
      totals: emptyTotals(),
      turnCount: 0,
      lastActivityAt: new Date(chat.createdAtMs).toISOString(),
      running: false,
      models: [],
    },
  };
}

// No `available` gate (CAN-6180 decision 5, no new flag): these read only
// the caller's own cloud tasks, which the connection route already serves
// behind the cloud surface gate, as the chat reads do.
export const WEB_CORE_COST_OPERATIONS = {
  'core.cost.scope.get': defineWebCoreOperation(
    'core.cost.scope.get',
    CORE_QUERY_DEFINITIONS['core.cost.scope.get'],
    ({ session, params }) => getWebCoreCostScope(session, params),
  ),
  'core.cost.chat.get': defineWebCoreOperation(
    'core.cost.chat.get',
    CORE_QUERY_DEFINITIONS['core.cost.chat.get'],
    ({ session, params }) => getWebCoreCostChat(session, params),
  ),
};
