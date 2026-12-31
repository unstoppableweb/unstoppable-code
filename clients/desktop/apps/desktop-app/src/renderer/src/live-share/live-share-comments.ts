import { createContext, useContext } from 'react';
import { create } from 'zustand';
import type { LiveShareComment } from '@canopy/protocol/canopy-core';
import type {
  LiveShareCommentBlock,
  LiveSharePresenceBlock,
} from '@canopy/agent-transcript';
import type { ChatMessage } from '@/stores/chat/types';

/*
 * Live share messages in a chat's display list (CAN-10119, P5). Comments
 * come from the host's comment store, never the transcript, and are merged
 * here, at render time, as synthetic `system` rows carrying one display-only
 * `live_share_comment` block. They never enter the chat store, so nothing
 * persists, projects or sends them; the storage validator refuses the block
 * if one ever reached it.
 *
 * Room mode (CAN-10563): the owner's own room messages come the same way
 * (`byOwner`), messages in a row from one person stack under one name, and
 * arrival and departure lines merge in by time on `live_share_presence`
 * rows, which are never stored either.
 */

/** A run of messages from one person stacks while each follows within this. */
const RUN_GAP_MS = 5 * 60_000;

/** Synthetic row ids; never a transcript message id. */
const ROW_PREFIX = 'live-share-comment:';

const EXCERPT_LENGTH = 80;

function messageExcerpt(message: ChatMessage): string | null {
  for (const block of message.blocks) {
    if (block.type !== 'text') continue;
    const text = block.text.replace(/\s+/g, ' ').trim();
    if (text.length === 0) continue;
    return text.length > EXCERPT_LENGTH
      ? `${text.slice(0, EXCERPT_LENGTH)}…`
      : text;
  }
  return null;
}

/**
 * Each comment's row, kept while the comment and its reply excerpt are
 * unchanged, so a streaming reply elsewhere in the chat doesn't give every
 * row (and the turns around it) a new identity.
 */
const rowCache = new Map<
  string,
  {
    readonly comment: LiveShareComment;
    readonly excerpt: string | null;
    readonly continued: boolean;
    readonly row: ChatMessage;
  }
>();
/** Rows kept across chats; the oldest go first. */
const ROW_CACHE_LIMIT = 2_000;

/** The same comment as far as its row shows, even as a new object. */
function sameComment(a: LiveShareComment, b: LiveShareComment): boolean {
  return (
    a === b ||
    (a.commentId === b.commentId &&
      a.chatId === b.chatId &&
      a.body === b.body &&
      a.authorName === b.authorName &&
      a.authorRemoved === b.authorRemoved &&
      a.own === b.own &&
      a.createdAt === b.createdAt &&
      a.anchorMessageId === b.anchorMessageId &&
      a.byOwner === b.byOwner)
  );
}

function commentRow(
  comment: LiveShareComment,
  byId: ReadonlyMap<string, ChatMessage>,
  continued: boolean,
): ChatMessage {
  const anchor =
    comment.anchorMessageId === null
      ? undefined
      : byId.get(comment.anchorMessageId);
  const excerpt =
    comment.anchorMessageId === null
      ? null
      : ((anchor && messageExcerpt(anchor)) ?? 'an earlier message');
  const cached = rowCache.get(comment.commentId);
  if (
    cached !== undefined &&
    cached.excerpt === excerpt &&
    cached.continued === continued &&
    sameComment(cached.comment, comment)
  )
    return cached.row;
  const timestamp = Date.parse(comment.createdAt);
  const block: LiveShareCommentBlock = {
    type: 'live_share_comment',
    commentId: comment.commentId,
    authorName: comment.authorName,
    authorRemoved: comment.authorRemoved,
    own: comment.own,
    body: comment.body,
    timestamp,
    anchorMessageId: comment.anchorMessageId,
    replyExcerpt: excerpt,
    ...(comment.byOwner === true && { byOwner: true }),
    ...(continued && { continued: true }),
  };
  const row: ChatMessage = {
    id: `${ROW_PREFIX}${comment.commentId}`,
    role: 'system',
    blocks: [block],
    timestamp,
  };
  rowCache.delete(comment.commentId);
  rowCache.set(comment.commentId, { comment, excerpt, continued, row });
  if (rowCache.size > ROW_CACHE_LIMIT) {
    const oldest = rowCache.keys().next().value;
    if (oldest !== undefined) rowCache.delete(oldest);
  }
  return row;
}

/** An arrival or departure line, while the chat is open (CAN-10563). */
export interface LiveSharePresenceLineEntry {
  readonly lineId: string;
  readonly text: string;
  /** Unix ms. */
  readonly at: number;
}

function presenceRow(line: LiveSharePresenceLineEntry): ChatMessage {
  const block: LiveSharePresenceBlock = {
    type: 'live_share_presence',
    lineId: line.lineId,
    text: line.text,
    timestamp: line.at,
  };
  return {
    id: `${PRESENCE_ROW_PREFIX}${line.lineId}`,
    role: 'system',
    blocks: [block],
    timestamp: line.at,
  };
}

/** Synthetic presence row ids; never a transcript message id. */
const PRESENCE_ROW_PREFIX = 'live-share-presence:';

/** Who wrote it, for runs: the owner, or the recorded author. */
function authorKey(comment: LiveShareComment): string {
  return comment.byOwner === true ? '\0owner' : comment.authorName;
}

/**
 * The chat's messages with its comments placed by time: each after the last
 * message at or before it was written. Returns `messages` itself when there
 * are none, so memoized rendering is unchanged. While older pages aren't
 * loaded, comments older than the first loaded message wait for their page
 * instead of stacking at the top. A comment that follows one from the same
 * person, with nothing between them, stacks under it (CAN-10563); presence
 * lines merge in by time.
 */
export function mergeLiveShareComments(
  messages: ChatMessage[],
  comments: readonly LiveShareComment[],
  options: {
    readonly olderNotLoaded?: boolean;
    readonly presence?: readonly LiveSharePresenceLineEntry[];
  } = {},
): ChatMessage[] {
  const presence = options.presence ?? [];
  if (comments.length === 0 && presence.length === 0) return messages;
  const byId = new Map(messages.map((message) => [message.id, message]));
  const loadedFrom =
    options.olderNotLoaded === true ? messages[0]?.timestamp : undefined;
  const sorted = [...comments].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  // Every other row's time, sorted, to tell whether one falls inside a run.
  const times = [
    ...messages.map((message) => message.timestamp),
    ...presence.map((line) => line.at),
  ].sort((a, b) => a - b);
  const between = (from: number, to: number): boolean => {
    // The first time at or after `from`, by binary search.
    let low = 0;
    let high = times.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((times[middle] ?? Infinity) < from) low = middle + 1;
      else high = middle;
    }
    return (times[low] ?? Infinity) < to;
  };
  const rows = [
    ...sorted.map((comment, index) => {
      const previous = sorted[index - 1];
      const at = Date.parse(comment.createdAt);
      const continued =
        previous !== undefined &&
        authorKey(previous) === authorKey(comment) &&
        comment.anchorMessageId === null &&
        at - Date.parse(previous.createdAt) <= RUN_GAP_MS &&
        !between(Date.parse(previous.createdAt), at);
      return commentRow(comment, byId, continued);
    }),
    ...presence.map(presenceRow),
  ]
    .filter((row) => loadedFrom === undefined || row.timestamp >= loadedFrom)
    .sort((a, b) => a.timestamp - b.timestamp);
  const merged: ChatMessage[] = [];
  const pending = [...rows];
  for (const message of messages) {
    while (pending[0] !== undefined && pending[0].timestamp < message.timestamp)
      merged.push(...pending.splice(0, 1));
    merged.push(message);
  }
  merged.push(...pending);
  return merged;
}

/** What the surface showing the bubbles lets the person do with them. */
export interface LiveShareCommentActions {
  /** The owner's Attach to prompt. */
  readonly attach?: (block: LiveShareCommentBlock) => void;
  /** Delete: any for the owner, only `own` for a viewer. */
  readonly remove?: (block: LiveShareCommentBlock) => void;
  readonly canRemove?: (block: LiveShareCommentBlock) => boolean;
  /** A viewer's Reply on a message: their next message answers it. */
  readonly reply?: (messageId: string) => void;
  /** Who wrote the comment a sent message quotes, while the chat has it. */
  readonly quotedAuthor?: (commentId: string) => string | null;
  /**
   * The owner's Send to agent on their own room message (CAN-10563): a turn
   * with its text, as if sent with `@agent`.
   */
  readonly sendToAgent?: (block: LiveShareCommentBlock) => void;
  /**
   * Who the owner is, for the owner's room messages: their recorded name,
   * or `name` where it's known better (a viewer's share row).
   */
  readonly owner?: {
    readonly name?: string;
    readonly image: string | null;
    /** The person reading is the owner: their messages carry "You". */
    readonly reading: boolean;
  };
  /**
   * The person reading, for highlighting messages that mention them
   * (`@Priya`, CAN-10563); null when unknown.
   */
  readonly readerName?: string | null;
}

export const LiveShareCommentActionsContext =
  createContext<LiveShareCommentActions | null>(null);

export function useLiveShareCommentActions(): LiveShareCommentActions | null {
  return useContext(LiveShareCommentActionsContext);
}

/** The quote an owner attached in one chat's composer, until Send. */
export interface LiveShareAttachedQuote {
  readonly commentId: string;
  readonly authorName: string;
}

interface LiveShareQuoteState {
  readonly byChat: Readonly<Record<string, LiveShareAttachedQuote>>;
  attach(chatId: string, quote: LiveShareAttachedQuote): void;
  clear(chatId: string): void;
}

/**
 * One attached quote per chat composer (D25: "Quoted <name>'s message").
 * Attaching or removing never sends; the composer's Send carries only the
 * comment id, as the message's quote marker.
 */
export const useLiveShareQuoteStore = create<LiveShareQuoteState>((set) => ({
  byChat: {},
  attach: (chatId, quote): void =>
    set((state) => ({ byChat: { ...state.byChat, [chatId]: quote } })),
  clear: (chatId): void =>
    set((state) =>
      chatId in state.byChat
        ? {
            byChat: Object.fromEntries(
              Object.entries(state.byChat).filter(([id]) => id !== chatId),
            ),
          }
        : state,
    ),
}));
