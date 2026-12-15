import { isCloudAgentTasksEnabledForChat } from '@/lib/feature-flags/cloud-agent-tasks';
import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  getCoreFacade,
} from '@/lib/agentic-core/core-facade';
import { z } from 'zod';
import type {
  CloudAgentTaskError,
  CloudHarnessWarning,
} from '@/lib/cloud/core-wire';
import {
  assertCloudModelSelectableForUser,
  chatTranscriptChain,
  conversationProtocolMismatch,
  knownChatTranscriptChain,
  readChatToolActivity,
  type ChatActivityReads,
  type ChatToolActivityRead,
  readForkSourceToolActivity,
  postConversationTurn,
  resolveEffectiveChatModelDefinitionId,
  prepareChatModelLibraryForTurn,
  nameChatFromFirstMessage,
  withOwnedChatExecution,
  type ChatTranscriptChain,
  type CloudChatToolActivity,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { parseAdditionalContextItems } from '@/lib/cloud/cloud-chat-attachments';
import type { HistoryReadBudget } from '@/lib/cloud/cloud-history-read-budget';
import {
  assertSameResend,
  inReplacedSession,
} from '@/lib/cloud/cloud-chat-earlier-sessions';
import { parseWorkspaceFileReferences } from '@/lib/cloud/cloud-chat-file-references';
import type { CloudHiddenContextItem } from '@/lib/cloud/cloud-hidden-context';
import {
  coreHiddenContextItems,
  coreTurnSender,
} from '@/lib/cloud/cloud-hidden-context-placement';
import {
  agentSentFromCoreSender,
  replayedCoreSender,
  type CloudTurnSender,
} from '@/lib/cloud/cloud-agent-sender';
import { withCloudTurnProvenanceSenders } from '@/lib/cloud/cloud-turn-provenance-senders';
import { adoptCloudChatAttachments } from '@/lib/cloud/cloud-workspace-files';
import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import type { CoreThinkingUpdate } from '@/lib/agentic-core/types';
import { assertCoreModelAllowedForUser } from '@/lib/model-policy/model-policy-service';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { resolveCloudAutoModel } from '@/lib/cloud/auto-model-routing';
import type { RemoteControlTurnTimerAutoRoutedModel } from '@canopy/protocol/remote-control/shell';
import type {
  QueuedTurnEditHoldInput,
  QueuedTurnEditHoldReceipt,
  QueuedTurnEditHoldReleaseReceipt,
  ConversationAcceptedTurn,
  ConversationCommandInput,
  ConversationCommandReceipt,
  ConversationDiscoveryMetadata,
  ConversationHistoryPage,
  ConversationMessage,
  ConversationSendInput,
  ConversationSnapshot,
  ConversationTurn,
} from './conversation-v2-wire';
import { textOfConversationContent } from './conversation-content';
import { measureCloudLatency } from '@/lib/cloud/cloud-latency';
import { thinkingEffortForTurnModel } from '@/lib/cloud/cloud-turn-thinking';
import { isTerminalChatSessionStatus } from '@/lib/cloud/cloud-session-status';

function contractViolation(message: string): CoreApiError {
  return new CoreApiError(502, message, CORE_CONTRACT_VIOLATION);
}

export async function discoverOwnedConversation(
  chat: OwnedChat,
): Promise<ConversationDiscoveryMetadata> {
  const session = await getCoreFacade().getAgentSession(
    chat.accountId,
    chat.coreAgentSessionId,
  );
  if (session.id !== chat.coreAgentSessionId) {
    throw contractViolation(
      'agentic-core returned metadata for a different conversation session',
    );
  }
  return {
    sessionId: session.id,
    // Published Core omits the field for persisted v1 sessions. Only this
    // successful authenticated read may apply that compatibility convention.
    protocolVersion: session.protocolVersion ?? 1,
  };
}

async function assertV2(chat: OwnedChat): Promise<void> {
  const binding = await discoverOwnedConversation(chat);
  if (binding.protocolVersion !== 2) {
    throw conversationProtocolMismatch(binding);
  }
}

function assertResponseBinding(
  chat: OwnedChat,
  response: { readonly protocolVersion: 2; readonly sessionId: string },
): void {
  if (response.sessionId !== chat.coreAgentSessionId) {
    throw contractViolation(
      'agentic-core returned data for a different conversation session',
    );
  }
}

export async function acceptedClientRequest(
  chat: OwnedChat,
  clientRequestId: string,
  options?: {
    readonly newestPageOnly?: boolean;
    /** A bounded read stops at the command, and throws past its budget. */
    readonly budget?: HistoryReadBudget;
  },
): Promise<{
  readonly receipt: ConversationAcceptedTurn;
  readonly isLatest: boolean;
} | null> {
  const seenCursors = new Set<string>();
  let acceptedStateVersion: string | null = null;
  let targetTurn: ConversationTurn | null = null;
  let targetMessage: ConversationMessage | null = null;
  let latestQueueOrder: bigint | null = null;
  let cursor: string | undefined;
  do {
    const page = cursor === undefined ? { limit: 100 } : { cursor, limit: 100 };
    const budget = options?.budget;
    const result =
      budget === undefined
        ? await getCoreFacade().getAgentConversation(
            chat.accountId,
            chat.coreAgentSessionId,
            page,
          )
        : await budget.readPage((signal) =>
            getCoreFacade().getAgentConversation(
              chat.accountId,
              chat.coreAgentSessionId,
              { ...page, signal },
            ),
          );
    assertResponseBinding(chat, result);
    const pageStateVersion =
      typeof result.stateVersion === 'string'
        ? result.stateVersion
        : typeof result.snapshotStateVersion === 'string'
          ? result.snapshotStateVersion
          : null;
    if (pageStateVersion === null) {
      throw contractViolation(
        'agentic-core omitted the conversation snapshot state version',
      );
    }
    if (acceptedStateVersion === null) acceptedStateVersion = pageStateVersion;
    else if (acceptedStateVersion !== pageStateVersion) {
      throw contractViolation(
        'agentic-core changed the conversation snapshot while paging history',
      );
    }
    for (const turn of result.turns) {
      const queueOrder = BigInt(turn.queueOrder);
      if (latestQueueOrder === null || queueOrder > latestQueueOrder) {
        latestQueueOrder = queueOrder;
      }
      if (turn.clientRequestId === clientRequestId) {
        targetTurn = turn;
        targetMessage =
          result.messages.find(
            (message) => message.id === turn.userMessageId,
          ) ?? null;
      }
    }
    const nextCursor = result.historyCursor ?? undefined;
    if (!result.hasMoreHistory || options?.newestPageOnly === true) break;
    if (options?.budget !== undefined && targetTurn !== null) break;
    if (nextCursor === undefined) {
      throw contractViolation(
        'agentic-core omitted a required conversation history cursor',
      );
    }
    if (seenCursors.has(nextCursor)) {
      throw contractViolation(
        'agentic-core returned a repeated conversation history cursor',
      );
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (cursor !== undefined);
  if (targetTurn === null) return null;
  if (
    acceptedStateVersion === null ||
    targetMessage === null ||
    targetMessage.role !== 'USER' ||
    targetMessage.clientRequestId !== clientRequestId ||
    targetMessage.turnId !== targetTurn.turnId
  ) {
    throw contractViolation(
      'agentic-core omitted canonical data for an accepted conversation turn',
    );
  }
  return {
    isLatest: BigInt(targetTurn.queueOrder) === latestQueueOrder,
    receipt: {
      protocolVersion: 2,
      sessionId: chat.coreAgentSessionId,
      turn: targetTurn,
      message: targetMessage,
      acceptedStateVersion,
      replayed: true,
    },
  };
}

/**
 * The v2 turn the session `chat` left accepted under the request id,
 * answered on the chat's current session so a page bound to either session
 * can settle it: the turn is history there, older than any snapshot's state.
 */
export async function acceptedTurnInEarlierSession(
  chat: OwnedChat,
  clientRequestId: string,
  content: unknown,
): Promise<ConversationAcceptedTurn | null> {
  const found = await inReplacedSession(
    chat,
    async (replaced) =>
      (
        await acceptedClientRequest(replaced, clientRequestId, {
          newestPageOnly: true,
        })
      )?.receipt ?? null,
  );
  if (found === null) return null;
  assertSameResend(
    textOfConversationContent(found.message.content),
    textOfConversationContent(content),
  );
  return {
    ...found,
    sessionId: chat.coreAgentSessionId,
    acceptedStateVersion: '0',
  };
}

/**
 * What an earlier session of `chat` did with `clientRequestId`: the turn it
 * accepted, `null` once it ended without accepting it, or `'open'` while it
 * can still accept it. The status is read before the history, so a session
 * that had ended cannot accept the request after the history was read.
 */
export async function priorSessionTurn(
  chat: OwnedChat,
  sessionId: string,
  clientRequestId: string,
): Promise<ConversationAcceptedTurn | 'open' | null> {
  const session = await getCoreFacade().getAgentSession(
    chat.accountId,
    sessionId,
  );
  const accepted = await acceptedClientRequest(
    { ...chat, coreAgentSessionId: sessionId },
    clientRequestId,
  );
  if (accepted !== null) return accepted.receipt;
  return isTerminalChatSessionStatus(session.status) ? null : 'open';
}

/** A history cursor this server did not mint, or for another chat's history. */
export class CloudConversationCursorError extends Error {
  constructor() {
    super('invalid cursor');
    this.name = 'CloudConversationCursorError';
  }
}

/**
 * Prefix of a history cursor across a chat's session chain (REG-3022 C3).
 * Core's own cursor is HMAC-bound to one session; this one names the session
 * of the chain it continues in, Core's cursor there, and the snapshot state
 * version the client pages under.
 */
const CHAINED_HISTORY_CURSOR_PREFIX = 'chain1.';

const ChainedHistoryCursor = z.object({
  /** A session of the chat's chain, checked against the server's chain. */
  s: z.string().min(1),
  /** Core's cursor within that session; null for its newest page. */
  c: z.string().min(1).nullable(),
  /** The state version of the snapshot the client pages under. */
  v: z.string().regex(/^\d+$/),
});

type ChainedHistoryCursorV1 = z.infer<typeof ChainedHistoryCursor>;

function encodeChainedHistoryCursor(cursor: ChainedHistoryCursorV1): string {
  return (
    CHAINED_HISTORY_CURSOR_PREFIX +
    Buffer.from(JSON.stringify(cursor)).toString('base64url')
  );
}

/** Null for a cursor without the prefix (Core's own); throws when unreadable. */
function decodeChainedHistoryCursor(
  cursor: string,
): ChainedHistoryCursorV1 | null {
  if (!cursor.startsWith(CHAINED_HISTORY_CURSOR_PREFIX)) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(
      Buffer.from(
        cursor.slice(CHAINED_HISTORY_CURSOR_PREFIX.length),
        'base64url',
      ).toString('utf8'),
    );
  } catch {
    throw new CloudConversationCursorError();
  }
  const parsed = ChainedHistoryCursor.safeParse(decoded);
  if (!parsed.success) throw new CloudConversationCursorError();
  return parsed.data;
}

/**
 * The cursor after a page of the chain's session at `index`: Core's next
 * page there, else the newest page of the session before it, else none.
 */
function nextChainedHistoryCursor(
  sessions: readonly string[],
  index: number,
  page: {
    readonly hasMoreHistory: boolean;
    readonly historyCursor: string | null;
  },
  stateVersion: string,
): string | null {
  const session = sessions[index];
  if (page.hasMoreHistory && page.historyCursor !== null) {
    return encodeChainedHistoryCursor({
      s: session,
      c: page.historyCursor,
      v: stateVersion,
    });
  }
  const earlier = sessions[index - 1];
  return earlier === undefined
    ? null
    : encodeChainedHistoryCursor({ s: earlier, c: null, v: stateVersion });
}

/** Core's history page size when a request names none. */
const CORE_CONVERSATION_DEFAULT_LIMIT = 100;

function isHistoryPage(
  value: ConversationSnapshot | ConversationHistoryPage,
): value is ConversationHistoryPage {
  return value['@type'] === 'agent_conversation_history_page';
}

/** An earlier session that is gone or never spoke v2: its history ends. */
function earlierHistoryUnavailable(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    (error.status === 404 ||
      error.code === 'AGENT_CONVERSATION_PROTOCOL_MISMATCH')
  );
}

/** The chain a v2 read pages through, with no read for an unlinked chat. */
function conversationChain(
  chat: OwnedChat,
): ChatTranscriptChain | Promise<ChatTranscriptChain> {
  return knownChatTranscriptChain(chat) ?? chatTranscriptChain(chat);
}

/**
 * An earlier session's rows, marked with their `historySegment` (-1 for the
 * session before the current one, and so on): message sequences and queue
 * orders restart in every session, so the client orders by segment first.
 * A turn that session still had queued or running ended with the rebuild:
 * it reads INTERRUPTED, so its prompt stays visible, as in the v1
 * transcript, and is never taken for the chat's active or queued turn.
 */
function earlierSessionRows(
  page: ConversationSnapshot | ConversationHistoryPage,
  distance: number,
): {
  readonly messages: ConversationMessage[];
  readonly turns: ConversationTurn[];
} {
  const historySegment = -distance;
  return {
    messages: page.messages.map((message) => ({ ...message, historySegment })),
    turns: page.turns.map((turn) => ({
      ...turn,
      ...(turn.status === 'QUEUED' || turn.status === 'RUNNING'
        ? { status: 'INTERRUPTED' as const }
        : {}),
      historySegment,
    })),
  };
}

/**
 * Marks the newest row of each earlier session whose tool details could not
 * be read whole (`historyToolActivityIncomplete`), so the client says so
 * after it instead of showing its tool calls without details.
 */
function withToolActivityIncomplete(
  messages: readonly ConversationMessage[],
  sessions: readonly string[],
  incompleteSessionIds: readonly string[],
): ConversationMessage[] {
  const currentIndex = sessions.length - 1;
  const segments = new Set(
    incompleteSessionIds.flatMap((sessionId) => {
      const index = sessions.indexOf(sessionId);
      return index < 0 || index === currentIndex ? [] : [index - currentIndex];
    }),
  );
  const newest = new Map<number, number>();
  messages.forEach((message, position) => {
    const segment = message.historySegment ?? 0;
    if (segments.has(segment)) newest.set(segment, position);
  });
  const marked = new Set(newest.values());
  return messages.map((message, position) =>
    marked.has(position)
      ? { ...message, historyToolActivityIncomplete: true }
      : message,
  );
}

/**
 * The oldest row of a read that reached the end of a chain cut at its bound
 * says older history is unavailable, so the client never ends it silently.
 */
function withHistoryIncomplete(
  messages: readonly ConversationMessage[],
  chain: ChatTranscriptChain,
  historyCursor: string | null,
): ConversationMessage[] {
  const [oldest, ...rest] = messages;
  if (!chain.truncated || historyCursor !== null || oldest === undefined) {
    return [...messages];
  }
  return [{ ...oldest, historyIncomplete: true }, ...rest];
}

/**
 * The snapshot of a chained chat: the current session's own (lifecycle,
 * queue, stream and state version stay that session's alone), filled from
 * the sessions before it when it holds fewer than the page's messages, newest
 * session first and returned in transcript order, so a transcript right
 * after a rebuild still shows the conversation before it. `sessions` names
 * the sessions whose rows it returns, oldest first.
 */
async function chainedConversationSnapshot(
  chat: OwnedChat,
  chain: ChatTranscriptChain,
  limit: number | undefined,
  agentTasks: boolean,
): Promise<{
  readonly snapshot: ConversationSnapshot;
  readonly sessions: readonly string[];
}> {
  const sessions = chain.sessionIds;
  const currentIndex = sessions.length - 1;
  const snapshot = await getCoreFacade().getAgentConversation(
    chat.accountId,
    chat.coreAgentSessionId,
    limit === undefined ? { agentTasks } : { limit, agentTasks },
  );
  assertResponseBinding(chat, snapshot);
  if (isHistoryPage(snapshot)) {
    throw contractViolation(
      'agentic-core answered a history page for a conversation snapshot',
    );
  }
  const stateVersion = snapshot.stateVersion;
  if (snapshot.hasMoreHistory) {
    const historyCursor = nextChainedHistoryCursor(
      sessions,
      currentIndex,
      snapshot,
      stateVersion,
    );
    return {
      snapshot: { ...snapshot, hasMoreHistory: true, historyCursor },
      sessions: [chat.coreAgentSessionId],
    };
  }
  let remaining =
    (limit ?? CORE_CONVERSATION_DEFAULT_LIMIT) - snapshot.messages.length;
  let historyCursor = nextChainedHistoryCursor(
    sessions,
    currentIndex,
    snapshot,
    stateVersion,
  );
  // Read newest session first; returned oldest first.
  let historyIncomplete = false;
  const filled: {
    readonly sessionId: string;
    readonly messages: ConversationMessage[];
    readonly turns: ConversationTurn[];
  }[] = [];
  for (let index = currentIndex - 1; index >= 0 && remaining > 0; index -= 1) {
    const sessionId = sessions[index];
    let page: ConversationSnapshot | ConversationHistoryPage;
    try {
      page = await getCoreFacade().getAgentConversation(
        chat.accountId,
        sessionId,
        { limit: remaining, agentTasks },
      );
    } catch (error) {
      if (earlierHistoryUnavailable(error)) {
        historyIncomplete = true;
        historyCursor = null;
        break;
      }
      // Transient: the snapshot stands, and the next page retries here.
      historyCursor = encodeChainedHistoryCursor({
        s: sessionId,
        c: null,
        v: stateVersion,
      });
      break;
    }
    if (page.sessionId !== sessionId) {
      throw contractViolation(
        'agentic-core returned data for a different conversation session',
      );
    }
    filled.unshift({
      sessionId,
      ...earlierSessionRows(page, currentIndex - index),
    });
    remaining -= page.messages.length;
    historyCursor = nextChainedHistoryCursor(
      sessions,
      index,
      page,
      stateVersion,
    );
  }
  return {
    snapshot: {
      ...snapshot,
      messages: withHistoryIncomplete(
        [...filled.flatMap((entry) => entry.messages), ...snapshot.messages],
        { ...chain, truncated: chain.truncated || historyIncomplete },
        historyCursor,
      ),
      ...(historyIncomplete || (chain.truncated && historyCursor === null)
        ? { historyIncomplete: true }
        : {}),
      turns: [...filled.flatMap((entry) => entry.turns), ...snapshot.turns],
      hasMoreHistory: historyCursor !== null,
      historyCursor,
    },
    sessions: [
      ...filled.map((entry) => entry.sessionId),
      chat.coreAgentSessionId,
    ],
  };
}

interface SnapshotReadOptions {
  readonly limit?: number;
  /** History rows to skip from the oldest, for a chat on one session (REG-3112). */
  readonly offset?: number;
  /**
   * A transcript page's position window: honoured for a chat on one session
   * only; a chained chat's snapshot is read as without it, and says `chained`.
   */
  readonly positional?: true;
  /** Tool activity already read for this chat, kept across smaller pages (CAN-6924). */
  readonly activityReads?: ChatActivityReads;
}

/**
 * The chat's v2 snapshot and the durable tool activity of exactly the
 * sessions its rows come from (REG-3022 C3). The chain is computed once and
 * shared by both reads; an unlinked chat costs no chain read, and its Core
 * snapshot and tool feed are read together as before.
 */
export async function loadOwnedConversationSnapshot(
  chat: OwnedChat,
  options: SnapshotReadOptions = {},
): Promise<{
  readonly snapshot: ConversationSnapshot;
  readonly taskErrors?: readonly CloudAgentTaskError[];
  readonly toolActivity: readonly CloudChatToolActivity[];
  readonly keptSettingsWarnings?: readonly CloudHarnessWarning[];
  readonly latestCompaction?: ChatToolActivityRead['latestCompaction'];
  /** The chat spans more than one Core session (a rebuilt worktree). */
  readonly chained?: true;
}> {
  const loaded = await loadUnattributedConversationSnapshot(chat, options);
  return {
    ...loaded,
    snapshot: {
      ...loaded.snapshot,
      messages: await withCloudTurnProvenanceSenders(
        chat.chatId,
        loaded.snapshot.messages,
      ),
    },
  };
}

async function loadUnattributedConversationSnapshot(
  chat: OwnedChat,
  options: SnapshotReadOptions,
): Promise<{
  readonly snapshot: ConversationSnapshot;
  readonly taskErrors?: readonly CloudAgentTaskError[];
  readonly toolActivity: readonly CloudChatToolActivity[];
  readonly keptSettingsWarnings?: readonly CloudHarnessWarning[];
  readonly latestCompaction?: ChatToolActivityRead['latestCompaction'];
  readonly chained?: true;
}> {
  const known = knownChatTranscriptChain(chat);
  const [, chain, agentTasks] = await Promise.all([
    known === undefined ? assertV2(chat) : undefined,
    known ?? chatTranscriptChain(chat),
    isCloudAgentTasksEnabledForChat(chat),
  ]);
  if (chain.sessionIds.length <= 1) {
    const [snapshot, activity, forkActivity] = await Promise.all([
      (async (): Promise<ConversationSnapshot> => {
        if (known !== undefined) await assertV2(chat);
        const result = await getCoreFacade().getAgentConversation(
          chat.accountId,
          chat.coreAgentSessionId,
          {
            ...(options.limit === undefined ? {} : { limit: options.limit }),
            ...(options.offset === undefined ? {} : { offset: options.offset }),
            agentTasks,
          },
        );
        assertResponseBinding(chat, result);
        if (isHistoryPage(result)) {
          throw contractViolation(
            'agentic-core answered a history page for a conversation snapshot',
          );
        }
        return result;
      })(),
      readChatToolActivity(
        chat,
        [chat.coreAgentSessionId],
        options.activityReads,
      ),
      // A Core continue leaves one transcript session whose copied history's
      // tool events stay in the sessions it copied from (CAN-6276).
      readForkSourceToolActivity(chat, chain.sessionIds, options.activityReads),
    ]);
    return {
      snapshot,
      toolActivity: [...forkActivity, ...activity.toolActivity],
      taskErrors: activity.taskErrors,
      keptSettingsWarnings: activity.keptSettingsWarnings,
      latestCompaction: activity.latestCompaction,
    };
  }
  // shortcut: a chained chat's page window is not read by position (an ended session's left-open rows come back apart from Core's windows), so its pages walk the whole history as before; page it by position once Core returns those rows inline (REG-3154).
  const { snapshot, sessions } = await chainedConversationSnapshot(
    chat,
    chain,
    options.positional === true ? undefined : options.limit,
    agentTasks,
  );
  // A Core continue copied earlier history without its tool events: those
  // come from the sessions it copied from (CAN-6276).
  const [tools, forkActivity] = await Promise.all([
    readChatToolActivity(chat, sessions, options.activityReads),
    readForkSourceToolActivity(chat, chain.sessionIds, options.activityReads),
  ]);
  return {
    snapshot: {
      ...snapshot,
      messages: withToolActivityIncomplete(
        snapshot.messages,
        chain.sessionIds,
        tools.incompleteSessionIds,
      ),
    },
    toolActivity: [...forkActivity, ...tools.toolActivity],
    taskErrors: tools.taskErrors,
    keptSettingsWarnings: tools.keptSettingsWarnings,
    latestCompaction: tools.latestCompaction,
    chained: true,
  };
}

/**
 * The chat's v2 conversation (REG-3022 C3). A chat on one session reads
 * exactly as Core serves it. A rebuilt worktree's chat spans sessions (the
 * stored chain the server builds): its snapshot is the current session's,
 * filled from earlier sessions when short (`chainedConversationSnapshot`),
 * and paging back past what it returned continues into the sessions before
 * it. Every cursor handed out then is a chained one, naming its session,
 * which must be on this chat's chain (otherwise
 * `CloudConversationCursorError`). An earlier session's page is presented
 * under the current session's binding and snapshot version, its rows marked
 * with their `historySegment`, and the first page into a session carries
 * that session's tool activity.
 */
export async function loadOwnedConversation(
  chat: OwnedChat,
  options?: { readonly cursor?: string; readonly limit?: number },
  /** Tool activity already read for this chat, kept across smaller pages (CAN-6924). */
  activityReads?: ChatActivityReads,
): Promise<ConversationSnapshot | ConversationHistoryPage> {
  const loaded = await loadUnattributedConversation(
    chat,
    options,
    activityReads,
  );
  return {
    ...loaded,
    messages: await withCloudTurnProvenanceSenders(
      chat.chatId,
      loaded.messages,
    ),
  };
}

async function loadUnattributedConversation(
  chat: OwnedChat,
  options?: { readonly cursor?: string; readonly limit?: number },
  activityReads?: ChatActivityReads,
): Promise<ConversationSnapshot | ConversationHistoryPage> {
  const chained =
    options?.cursor === undefined
      ? null
      : decodeChainedHistoryCursor(options.cursor);
  const [, chain, agentTasks] = await Promise.all([
    assertV2(chat),
    conversationChain(chat),
    isCloudAgentTasksEnabledForChat(chat),
  ]);
  const sessions = chain.sessionIds;
  if (chained === null && sessions.length <= 1) {
    const result = await getCoreFacade().getAgentConversation(
      chat.accountId,
      chat.coreAgentSessionId,
      { ...options, agentTasks },
    );
    assertResponseBinding(chat, result);
    return result;
  }
  const limit = options?.limit === undefined ? {} : { limit: options.limit };
  const currentIndex = sessions.length - 1;
  if (chained === null && options?.cursor === undefined) {
    return (
      await chainedConversationSnapshot(chat, chain, options?.limit, agentTasks)
    ).snapshot;
  }
  if (chained === null) {
    // Core's own cursor on a chained chat: Core binds it to the current
    // session, and the next one handed out is chained.
    const page = await getCoreFacade().getAgentConversation(
      chat.accountId,
      chat.coreAgentSessionId,
      { ...options, agentTasks },
    );
    assertResponseBinding(chat, page);
    if (!isHistoryPage(page)) return page;
    const historyCursor = nextChainedHistoryCursor(
      sessions,
      currentIndex,
      page,
      page.snapshotStateVersion,
    );
    return { ...page, hasMoreHistory: historyCursor !== null, historyCursor };
  }
  const index = sessions.indexOf(chained.s);
  if (index < 0) throw new CloudConversationCursorError();
  const sessionId = sessions[index];
  const distance = currentIndex - index;
  let result: ConversationSnapshot | ConversationHistoryPage;
  try {
    result = await getCoreFacade().getAgentConversation(
      chat.accountId,
      sessionId,
      chained.c === null
        ? { ...limit, agentTasks }
        : { ...limit, cursor: chained.c, agentTasks },
    );
  } catch (error) {
    if (distance === 0 || !earlierHistoryUnavailable(error)) throw error;
    return {
      '@type': 'agent_conversation_history_page',
      protocolVersion: 2,
      sessionId: chat.coreAgentSessionId,
      snapshotStateVersion: chained.v,
      messageWatermark: '0',
      eventAfter: '0',
      messages: [],
      turns: [],
      historyIncomplete: true,
      hasMoreHistory: false,
      historyCursor: null,
    };
  }
  if (result.sessionId !== sessionId) {
    throw contractViolation(
      'agentic-core returned data for a different conversation session',
    );
  }
  const historyCursor = nextChainedHistoryCursor(
    sessions,
    index,
    result,
    chained.v,
  );
  const rows =
    distance === 0
      ? { messages: [...result.messages], turns: [...result.turns] }
      : earlierSessionRows(result, distance);
  // The first page into an earlier session brings that session's tools,
  // and says so when they could not be read whole.
  const tools =
    distance > 0 && chained.c === null
      ? await readChatToolActivity(chat, [sessionId], activityReads)
      : undefined;
  const toolActivity = tools?.toolActivity;
  return {
    '@type': 'agent_conversation_history_page',
    protocolVersion: 2,
    // Every page reads under the current session's binding and snapshot.
    sessionId: chat.coreAgentSessionId,
    snapshotStateVersion:
      distance === 0 && isHistoryPage(result)
        ? result.snapshotStateVersion
        : chained.v,
    messageWatermark: isHistoryPage(result)
      ? result.messageWatermark
      : String(
          result.messages.reduce(
            (highest, message) => Math.max(highest, message.seq),
            0,
          ),
        ),
    eventAfter: result.eventAfter,
    messages: withToolActivityIncomplete(
      withHistoryIncomplete(rows.messages, chain, historyCursor),
      sessions,
      tools?.incompleteSessionIds ?? [],
    ),
    turns: rows.turns,
    ...(chain.truncated && historyCursor === null
      ? { historyIncomplete: true }
      : {}),
    hasMoreHistory: historyCursor !== null,
    historyCursor,
    ...(toolActivity === undefined ? {} : { toolActivity: [...toolActivity] }),
    ...(tools?.taskErrors?.length ? { taskErrors: [...tools.taskErrors] } : {}),
  };
}

export async function postOwnedConversationTurn(
  chat: OwnedChat,
  input: Omit<ConversationSendInput, 'thinkingEffort'> & {
    readonly thinkingEffort?: CoreThinkingUpdate;
    /** Context only the model sees; Canopy alone supplies it. */
    readonly hiddenContext?: readonly CloudHiddenContextItem[];
    /** The agent that sent this turn; the server alone derives it. */
    readonly agentSender?: CloudTurnSender;
  },
  options?: {
    readonly after?: (callback: () => Promise<void>) => void;
    readonly user?: BrowserFeatureFlagUser & { id: number };
    /** Called once Core accepted the turn; see `postTurn`. */
    readonly onEffect?: () => void;
    /** Aborts the turn's Core post; see `postTurn`. */
    readonly signal?: AbortSignal;
    /** The turn's settings are not saved on the chat; see `postTurn`. */
    readonly keepChatSettings?: boolean;
    /**
     * The sender can answer secret requests: Core may offer the agent its
     * secret tools for this turn (agent secret requests).
     */
    readonly secretRequests?: boolean;
    /** A scheduled run's turn runs on the state it reconciled (CAN-10104). */
    readonly holdCapabilityState?: boolean;
  },
): Promise<ConversationAcceptedTurn> {
  await assertV2(chat);
  const workOwner = verifiedWorkOwnerForWorkspace(
    chat.workspaceOwnerOrganization,
  );
  const acceptedRetry =
    input.retryUncertain === true
      ? await acceptedClientRequest(chat, input.clientRequestId)
      : null;
  if (!acceptedRetry) chat = await prepareChatModelLibraryForTurn(chat);
  let requestedModelDefinitionId = input.modelDefinitionId;
  let authoritativeModelSelectionMode: 'auto' | 'manual' =
    chat.modelSelectionMode === 'auto' ? 'auto' : 'manual';
  let modelRoutingNotice: string | undefined;
  let autoRoutedModel: RemoteControlTurnTimerAutoRoutedModel | undefined;
  if (chat.modelSelectionMode === 'auto') {
    if (options?.user === undefined) {
      throw new Error('Auto routing user context is required');
    }
    const cloudAttachments = input.cloudAttachments ?? [];
    const imageCount = cloudAttachments.filter(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        'mimeType' in item &&
        typeof item.mimeType === 'string' &&
        item.mimeType.startsWith('image/'),
    ).length;
    const autoResolution = await resolveCloudAutoModel({
      user: options.user,
      chat,
      policyOwner: workOwner,
      prompt: textOfConversationContent(input.content),
      requestId: input.clientRequestId,
      thinkingLevel:
        input.thinkingEffort === undefined
          ? chat.thinkingLevel
          : input.thinkingEffort,
      fast: input.fastMode ?? chat.fastMode ?? false,
      attachmentCounts: {
        files: cloudAttachments.length + (input.fileReferences?.length ?? 0),
        images: imageCount,
        documents: cloudAttachments.length - imageCount,
      },
    });
    requestedModelDefinitionId = autoResolution.modelId;
    autoRoutedModel = {
      autoRoutedModel: autoResolution.modelId,
      autoRoutedModelLabel: autoResolution.modelLabel,
    };
    authoritativeModelSelectionMode =
      autoResolution.modelSelectionMode ?? 'auto';
    if (autoResolution.fallbackReason !== undefined) {
      modelRoutingNotice =
        autoResolution.fallbackReason === 'policy_blocked'
          ? `Model routing is unavailable for this account, so this chat is now using ${autoResolution.modelLabel}.`
          : `Model routing couldn’t choose a model, so this message used ${autoResolution.modelLabel}.`;
    }
  }
  const modelDefinitionId = await measureCloudLatency(
    'model_policy',
    { chatId: chat.chatId },
    async () => {
      const resolved = await resolveEffectiveChatModelDefinitionId(
        chat,
        requestedModelDefinitionId,
      );
      if (
        requestedModelDefinitionId === undefined ||
        resolved !== requestedModelDefinitionId
      ) {
        await assertCoreModelAllowedForUser(
          chat.userId,
          resolved,
          workOwner,
          workOwner,
        );
      } else {
        await assertCloudModelSelectableForUser(
          chat.userId,
          resolved,
          workOwner,
          workOwner,
        );
      }
      return resolved;
    },
  );
  // Clamped to the levels the turn's own model declares, once that model is
  // final, so Core never accepts a turn its runner must refuse (CAN-6632).
  const thinkingEffort = await thinkingEffortForTurnModel({
    accountId: chat.accountId,
    chatId: chat.chatId,
    modelDefinitionId,
    thinkingEffort: input.thinkingEffort,
  });
  const attachmentContext = parseAdditionalContextItems(
    input.cloudAttachments,
    {
      coreBaseUrl: getAgenticCoreConfig().baseUrl,
      accountId: chat.accountId,
      sessionId: chat.coreAgentSessionId,
    },
  );
  const workspaceContext = parseWorkspaceFileReferences(input.fileReferences);
  const attribution = coreTurnSender(input.agentSender, {
    projectId: chat.workspaceId,
    acceptedInputId: input.clientRequestId,
  });
  // A replay re-posts the sender labels Core accepted; see `replayedCoreSender`.
  const sender =
    attribution.sender === undefined || acceptedRetry === null
      ? attribution.sender
      : replayedCoreSender(
          attribution.sender,
          agentSentFromCoreSender(acceptedRetry.receipt.message.sender),
        );
  const combinedContext = [
    ...(workspaceContext ?? []),
    ...(attachmentContext ?? []),
    ...coreHiddenContextItems([
      ...attribution.hiddenContext,
      ...(input.hiddenContext ?? []),
    ]),
  ];
  const additionalContext =
    combinedContext.length === 0 ? undefined : combinedContext;
  const result = await postConversationTurn(
    chat,
    {
      clientRequestId: input.clientRequestId,
      content: input.content,
      ...(modelDefinitionId === undefined ? {} : { modelDefinitionId }),
      ...(thinkingEffort === undefined ? {} : { thinkingEffort }),
      ...(input.fastMode === undefined ? {} : { fastMode: input.fastMode }),
      ...(additionalContext === undefined ? {} : { additionalContext }),
      ...(sender === undefined ? {} : { sender }),
    },
    acceptedRetry === null &&
      options?.after === undefined &&
      options?.onEffect === undefined &&
      options?.signal === undefined &&
      options?.keepChatSettings !== true &&
      options?.secretRequests !== true &&
      options?.holdCapabilityState !== true
      ? undefined
      : {
          ...(acceptedRetry === null
            ? {}
            : { acceptedRetry: { isLatest: acceptedRetry.isLatest } }),
          ...(options?.after === undefined ? {} : { after: options.after }),
          ...(options?.onEffect === undefined
            ? {}
            : { onEffect: options.onEffect }),
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
          ...(options?.keepChatSettings === true
            ? { keepChatSettings: true }
            : {}),
          ...(options?.secretRequests === true ? { secretRequests: true } : {}),
          ...(options?.holdCapabilityState === true
            ? { holdCapabilityState: true }
            : {}),
        },
  );
  assertResponseBinding(chat, result);
  const prompt = textOfConversationContent(input.content);
  if (
    prompt.trim().length > 0 &&
    chat.title == null &&
    (!result.replayed || !chat.titleGeneration)
  ) {
    const name = (): Promise<void> => nameChatFromFirstMessage(chat, prompt);
    if (options?.after === undefined) await name();
    else options.after(name);
  }
  const attachmentIds = (attachmentContext ?? []).flatMap((item) =>
    item.kind === 'workspace-file' ? [] : [item.attachment.attachmentId],
  );
  if (attachmentIds.length > 0) {
    const adopt = (): Promise<void> =>
      adoptCloudChatAttachments({ chat, attachmentIds });
    if (options?.after === undefined) await adopt();
    else options.after(adopt);
  }
  return {
    ...result,
    modelDefinitionId: modelDefinitionId ?? null,
    modelSelectionMode: authoritativeModelSelectionMode,
    // The level this turn actually sent, which a clamp may have changed.
    ...(thinkingEffort === undefined ? {} : { thinkingEffort }),
    ...(modelRoutingNotice === undefined ? {} : { modelRoutingNotice }),
    // Per-turn attribution for the model routing chip, only when the turn
    // actually runs on the model Auto picked.
    ...(autoRoutedModel !== undefined &&
    autoRoutedModel.autoRoutedModel === modelDefinitionId
      ? { autoRouting: autoRoutedModel }
      : {}),
  };
}

/** Core alone owns lease persistence, time and dispatch policy. */
export async function holdOwnedConversationTurn(
  chat: OwnedChat,
  turnId: string,
  input: QueuedTurnEditHoldInput,
): Promise<QueuedTurnEditHoldReceipt | QueuedTurnEditHoldReleaseReceipt> {
  // Release deliberately stays available after execution support is gone.
  if (input.operation !== 'release') await assertV2(chat);
  return getCoreFacade().queuedTurnEditHold(
    chat.accountId,
    chat.coreAgentSessionId,
    turnId,
    input,
  );
}

export async function commandOwnedConversationTurn(
  chat: OwnedChat,
  turnId: string,
  operation: 'edit' | 'cancel' | 'promote',
  input: ConversationCommandInput,
): Promise<ConversationCommandReceipt> {
  await assertV2(chat);
  const command = (): Promise<ConversationCommandReceipt> =>
    getCoreFacade().commandAgentConversationTurn(
      chat.accountId,
      chat.coreAgentSessionId,
      turnId,
      operation,
      input,
    );
  // Promoting a queued turn starts it in the chat's sandbox: in a repository
  // worktree it runs under the turn's execution claim (REG-3022). Editing or
  // cancelling a queued turn starts nothing.
  const result =
    operation === 'promote'
      ? await withOwnedChatExecution(
          chat,
          'turn',
          `turn-promote:${chat.chatId}:${turnId}`,
          async (beforeDispatch) => {
            await beforeDispatch?.();
            return command();
          },
        )
      : await command();
  assertResponseBinding(chat, result);
  return result;
}
