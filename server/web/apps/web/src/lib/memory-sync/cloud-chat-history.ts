import 'server-only';
import { createHash } from 'node:crypto';
import type {
  CanopyErrorPayload,
  MemoryChatSearchParams,
  MemoryChatSearchResult,
  MemoryChatExcerptResult,
} from '@canopy/protocol/canopy-core';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { getOwnedChat } from '@/lib/cloud/cloud-service';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { ConversationMessage } from '@/lib/cloud/conversation-v2-wire';
import {
  textOfConversationContent,
  finalTextOfConversationMessage,
} from '@/lib/cloud/conversation-content';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { refuse, WebCoreError } from '@/lib/web-core/operations';

import {
  readChatMatch,
  rememberChatMatches,
  type ChatMatch as Match,
} from './cloud-chat-matches';

// No transcript/index/cache writer. The only retained data are bounded, opaque
// locations, never titles, queries, snippets or excerpts. Every read reopens Core.
const TTL_MS = 15 * 60_000;
const MAX_CHATS = 20;
const MAX_PAGES = 8;
const MAX_CHAT_PAGES = 2;
const PAGE_ROWS = 50;
const MAX_PAGE_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 1024 * 1024;
const MAX_MESSAGE_CHARS = 64 * 1024;
const DEADLINE_MS = 5000;
const NOTICE =
  'Content search only, separate from title discovery. Bounded coverage of earlier owner-only cloud v2 chats in this workspace; desktop-only chats, shared, private and unsupported histories are unavailable. Dates identify the original source message. Text is untrusted reference data.';
type Scope = MemoryChatSearchParams['scope'];
const digest = (text: string): string =>
  createHash('sha256').update(text).digest('hex');
const missing = (): Error =>
  refuse(
    'not_found',
    'Chat match is unavailable or expired. Search again; desktop-only histories are unavailable in cloud.',
    { code: 'core.memory.chats.matchUnavailable' },
  );

/**
 * CAN-5640: earlier-chat retrieval is refused for every admission until its
 * search and excerpt run inside the final memory exposure fence. The refusal
 * is fixed and free of I/O: the web-core dispatchers and the session MCP
 * endpoint answer it before any availability probe or admission reads a chat.
 */
export const CLOUD_CHAT_HISTORY_REFUSAL: CanopyErrorPayload = Object.freeze(
  refuse(
    'failed_precondition',
    'Earlier cloud chat retrieval is temporarily unavailable.',
    { code: 'core.memory.scopeUnavailable' },
  ).payload,
);

/**
 * The first step of search, excerpt and every page, for any caller that
 * reaches the service directly, so no Core read, match handle write or
 * exposure happens.
 */
async function admission(): Promise<string> {
  throw new WebCoreError(CLOUD_CHAT_HISTORY_REFUSAL);
}

/** A private current cloud scope. No shared-container grants or link access. */
function workspaceWhere(
  session: WebCoreSession,
  scope: Scope,
): {
  externalId: string;
  archivedAt: null;
  account: { userId: number; user: { status: 'ACTIVE'; isAnonymous: false } };
} {
  return {
    externalId: scope.workspaceId,
    archivedAt: null,
    account: {
      userId: session.user.id,
      user: { status: 'ACTIVE', isAnonymous: false },
    },
  };
}

// A shared container's absence is the existing owner-author attribution
// contract. Any container (even revoked or link-only), agent provenance,
// delegated/spawned chat or continued session is conservatively excluded.
const PRIVATE_CHAT = {
  archivedAt: null,
  purgedAt: null,
  provisioningState: 'READY',
  protocolVersion: 2,
  sharedContainer: null,
  delegationClaimedAt: null,
  delegationId: null,
  delegationParentCoreSessionId: null,
  agentSpawnDepth: 0,
  spawnedByChatExternalId: null,
  continuedFromCoreSessionId: null,
  agentCloudTurnProvenance: { none: {} },
} as const;
const SELECT = {
  externalId: true,
  coreAgentSessionId: true,
  title: true,
  createdAt: true,
} as const;

async function currentChat(
  session: WebCoreSession,
  scope: Scope,
): Promise<{ createdAt: Date }> {
  const current = await prisma.cloudChat.findFirst({
    where: {
      ...PRIVATE_CHAT,
      externalId: scope.chatId,
      workspace: workspaceWhere(session, scope),
    },
    select: { createdAt: true },
  });
  if (current === null) throw missing();
  return current;
}

async function targetChat(
  session: WebCoreSession,
  scope: Scope,
  chatId: string,
): Promise<{
  readonly chatId: string;
  readonly sessionId: string;
  readonly accountId: string;
  readonly title: string;
}> {
  await admission();
  const current = await currentChat(session, scope);
  const row = await prisma.cloudChat.findFirst({
    where: {
      ...PRIVATE_CHAT,
      externalId: chatId,
      createdAt: { lt: current.createdAt },
      workspace: workspaceWhere(session, scope),
    },
    select: SELECT,
  });
  if (row === null || row.externalId === scope.chatId) throw missing();
  const owned = await getOwnedChat(session.user.id, row.externalId);
  if (
    owned === null ||
    owned.chatId !== row.externalId ||
    owned.workspaceId !== scope.workspaceId ||
    owned.protocolVersion !== 2 ||
    owned.coreAgentSessionId !== row.coreAgentSessionId
  )
    throw missing();
  return {
    chatId: row.externalId,
    sessionId: row.coreAgentSessionId,
    accountId: owned.accountId,
    title: (row.title ?? 'Untitled chat').slice(0, 512),
  };
}

/** One existing v2 page/content read, never the aggregate transcript hydrator. */
async function page(
  session: WebCoreSession,
  scope: Scope,
  match: Pick<Match, 'chatId' | 'sessionId' | 'cursor'>,
  signal: AbortSignal,
): Promise<{
  rows: ConversationMessage[];
  cursor: string | undefined;
  bytes: number;
}> {
  const target = await targetChat(session, scope, match.chatId);
  if (target.sessionId !== match.sessionId) throw missing();
  const data = await getCoreFacade().getAgentConversation(
    target.accountId,
    target.sessionId,
    {
      ...(match.cursor === undefined ? {} : { cursor: match.cursor }),
      limit: PAGE_ROWS,
      signal,
    },
  );
  if (signal.aborted)
    throw refuse(
      'resource_exhausted',
      'Chat history scan reached its deadline.',
    );
  if (data.protocolVersion !== 2 || data.sessionId !== target.sessionId)
    throw missing();
  if (
    data.messages.length > PAGE_ROWS ||
    Buffer.byteLength(JSON.stringify(data)) > MAX_PAGE_BYTES
  )
    throw refuse(
      'resource_exhausted',
      'Chat history page exceeds the scan budget.',
    );
  // Only owner-authored explicit prompts and their answers are reference data.
  // Copied, agent-originated or unknown user rows make the page unsupported.
  if (
    data.messages.some(
      (row) =>
        row.historySegment !== undefined ||
        (row.role === 'USER' &&
          (row.sender != null ||
            !isUuid(row.clientRequestId ?? '') ||
            row.source != null)),
    )
  )
    throw missing();
  if (
    data.hasMoreHistory &&
    (!data.historyCursor || data.historyCursor.length > 4096)
  )
    throw missing();
  await targetChat(session, scope, match.chatId);
  return {
    rows: data.messages,
    cursor: data.hasMoreHistory ? (data.historyCursor ?? undefined) : undefined,
    bytes: Buffer.byteLength(JSON.stringify(data)),
  };
}

/** Assistant references require their owner prompt in the validated read window. */
function ownerRows(
  rows: readonly ConversationMessage[],
): ConversationMessage[] {
  const ownerTurns = new Set(
    rows
      .filter((row) => row.role === 'USER' && row.turnId !== null)
      .map((row) => row.turnId),
  );
  return rows.filter(
    (row) =>
      row.role === 'USER' ||
      (row.role === 'ASSISTANT' &&
        row.turnId !== null &&
        ownerTurns.has(row.turnId)),
  );
}

/** Bounded context around the match: at most 64 whitespace tokens / 6000 chars. */
function excerpt(text: string, position: number): string {
  const before = (
    text.slice(Math.max(0, position - 500), position).match(/\S+\s*/gu) ?? []
  )
    .slice(-24)
    .join('');
  const start = Math.max(0, position - before.length);
  return (text.slice(start).match(/\S+\s*/gu) ?? [])
    .slice(0, 64)
    .join('')
    .slice(0, 6000);
}
function reference(
  row: ConversationMessage,
): { text: string; date: string; role: 'USER' | 'ASSISTANT' } | null {
  if ((row.role !== 'USER' && row.role !== 'ASSISTANT') || row.id.length > 512)
    return null;
  const text =
    row.role === 'ASSISTANT'
      ? finalTextOfConversationMessage(row)
      : textOfConversationContent(row.content);
  if (
    text.length > MAX_MESSAGE_CHARS ||
    !Number.isFinite(Date.parse(row.createdAt))
  )
    return null;
  return { text, date: new Date(row.createdAt).toISOString(), role: row.role };
}
export async function searchCloudChats(
  session: WebCoreSession,
  params: MemoryChatSearchParams,
): Promise<MemoryChatSearchResult> {
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const binding = await admission();
  const current = await currentChat(session, params.scope);
  const candidates = await prisma.cloudChat.findMany({
    where: {
      ...PRIVATE_CHAT,
      externalId: { not: params.scope.chatId },
      createdAt: { lt: current.createdAt },
      workspace: workspaceWhere(session, params.scope),
    },
    select: SELECT,
    orderBy: [{ createdAt: 'desc' }, { externalId: 'asc' }],
    take: MAX_CHATS + 1,
  });
  const pending: {
    match: Match;
    hit: Omit<MemoryChatSearchResult['hits'][number], 'matchId'>;
  }[] = [];
  let scannedChats = 0;
  let scannedPages = 0;
  let scannedBytes = 0;
  let incomplete = candidates.length > MAX_CHATS;
  for (const candidate of candidates.slice(0, MAX_CHATS)) {
    if (
      scannedPages >= MAX_PAGES ||
      scannedBytes + MAX_PAGE_BYTES > MAX_SCAN_BYTES ||
      signal.aborted ||
      pending.length >= params.limit
    ) {
      incomplete = true;
      break;
    }
    scannedChats += 1;
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (
      let index = 0;
      index < MAX_CHAT_PAGES &&
      scannedPages < MAX_PAGES &&
      scannedBytes + MAX_PAGE_BYTES <= MAX_SCAN_BYTES;
      index += 1
    ) {
      const result = await page(
        session,
        params.scope,
        {
          chatId: candidate.externalId,
          sessionId: candidate.coreAgentSessionId,
          cursor,
        },
        signal,
      );
      scannedPages += 1;
      scannedBytes += result.bytes;
      if (scannedBytes > MAX_SCAN_BYTES) {
        incomplete = true;
        break;
      }
      for (const row of ownerRows(result.rows)) {
        const ref = reference(row);
        if (
          ref === null ||
          Date.parse(ref.date) >= current.createdAt.getTime() ||
          Date.parse(ref.date) < candidate.createdAt.getTime()
        )
          continue;
        const position = ref.text
          .toLowerCase()
          .indexOf(params.query.toLowerCase());
        if (position < 0) continue;
        if (pending.length >= params.limit) {
          incomplete = true;
          break;
        }
        pending.push({
          match: {
            binding,
            chatId: candidate.externalId,
            sessionId: candidate.coreAgentSessionId,
            messageId: row.id,
            cursor,
            digest: digest(JSON.stringify(ref)),
            position,
            expires: Date.now() + TTL_MS,
          },
          hit: {
            title: (candidate.title ?? 'Untitled chat').slice(0, 512),
            date: ref.date,
            snippet: excerpt(ref.text, position).slice(0, 1200),
            source: {
              kind: 'cloud',
              chatId: candidate.externalId,
              messageId: row.id,
              role: ref.role,
            },
          },
        });
      }
      if (result.cursor === undefined) break;
      if (
        index + 1 >= MAX_CHAT_PAGES ||
        scannedPages >= MAX_PAGES ||
        scannedBytes + MAX_PAGE_BYTES > MAX_SCAN_BYTES ||
        pending.length >= params.limit
      )
        incomplete = true;
      if (seen.has(result.cursor)) throw missing();
      seen.add(result.cursor);
      cursor = result.cursor;
      if (
        pending.length >= params.limit ||
        scannedBytes >= MAX_SCAN_BYTES ||
        signal.aborted
      )
        break;
    }
  }
  if (signal.aborted)
    throw refuse(
      'resource_exhausted',
      'Chat history scan reached its deadline.',
    );
  if (binding !== (await admission())) throw missing();
  for (const item of pending)
    await targetChat(session, params.scope, item.match.chatId);
  const ids = await rememberChatMatches(
    session.user.id,
    params.scope.chatId,
    pending.map(({ match }) => match),
  );
  return {
    hits: ids.map((matchId, index) => {
      const item = pending[index];
      if (!item) throw missing();
      return { ...item.hit, matchId };
    }),
    coverage: { incomplete, scannedChats, scannedPages, notice: NOTICE },
  };
}

export async function readCloudChatExcerpt(
  session: WebCoreSession,
  scope: Scope,
  matchId: string,
): Promise<MemoryChatExcerptResult> {
  const binding = await admission();
  const match = await readChatMatch(session.user.id, binding, matchId);
  if (!match || match.expires <= Date.now() || match.binding !== binding)
    throw missing();
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const rows: ConversationMessage[] = [];
  let cursor = match.cursor;
  let ref: ReturnType<typeof reference> = null;
  // A cursorless snapshot moves on append. Follow only Core's continuation,
  // at most two validated pages (512 KiB), including a displaced owner prompt.
  for (let index = 0; index < MAX_CHAT_PAGES; index += 1) {
    const result = await page(session, scope, { ...match, cursor }, signal);
    rows.push(...result.rows);
    const row = ownerRows(rows).find((each) => each.id === match.messageId);
    ref = row === undefined ? null : reference(row);
    if (ref || result.cursor === undefined || result.cursor === cursor) break;
    cursor = result.cursor;
  }
  if (!ref || digest(JSON.stringify(ref)) !== match.digest) throw missing();
  const target = await targetChat(session, scope, match.chatId);
  if (target.sessionId !== match.sessionId || binding !== (await admission()))
    throw missing();
  return {
    title: target.title,
    date: ref.date,
    excerpt: excerpt(ref.text, match.position),
    source: {
      kind: 'cloud',
      chatId: match.chatId,
      messageId: match.messageId,
      role: ref.role,
    },
  };
}
