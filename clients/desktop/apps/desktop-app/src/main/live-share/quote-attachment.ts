import type {
  ChatSendMessageRequest,
  UsageInitiationSource,
} from '@canopy/desktop-shared/types';
import { LIVE_SHARE_COMMENT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import {
  LIVE_SHARE_QUOTE_REFUSED_MESSAGE,
  LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES,
  joinLiveShareAttached,
  liveShareQuoteUnavailableNotice,
  parseLiveShareQuoteMarker,
} from '@canopy/protocol/untrusted-quote';
import { quoteLiveShareCommentInDaemon } from '../canopy-runtime/daemon-live-share-comment-route';

/*
 * Attach to prompt (CAN-10119, P6). The owner's composer puts a quote marker
 * naming only the comment id on the message's first line, and it stays in
 * the visible text, so a resend carries the reference. Nothing the client
 * sends becomes quote text: every untrusted ingress refuses the
 * `live-share-quote` hidden context kind (`assertUntrustedChatInput`), and
 * no request ever carries one.
 *
 * - At the composer send ingress, main checks the comment is still in this
 *   chat's store, so a deleted or foreign one refuses the send and the
 *   draft comes back.
 * - At the turn's provider chokepoint, main asks core for it again by id;
 *   core returns it wrapped as attributed, untrusted data, which joins the
 *   turn's hidden context. Only a person's own send resolves a marker: an
 *   agent's message, a hook or an automation never does.
 *
 * Room mode (CAN-10563): an `@agent` send attaches room messages the same
 * way, one `room_message` marker each after any quote marker. Each resolves
 * by id from this chat's store: a viewer's wrapped as untrusted data, the
 * owner's own as part of their request. At most 20, and messages past 32 KiB
 * of text in all are left out with a notice.
 *
 * Under the daemon send route (CAN-10172) main only refuses a send that
 * isn't a person's own: core-daemon's `core.chat.message.send` checks the
 * comment in this chat's store itself, and `core.chat.turn.launch` resolves
 * it by id for the turn (apps/core-daemon/src/chat-live-share-quotes.ts).
 */

type QuoteRequest = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'text'
>;

export type LiveShareQuoteHiddenContext = Extract<
  NonNullable<ChatSendMessageRequest['hiddenContext']>,
  { kind: 'live-share-quote' }
>;

export class LiveShareQuoteUnavailableError extends Error {
  constructor(message = LIVE_SHARE_QUOTE_REFUSED_MESSAGE) {
    super(message);
    this.name = 'LiveShareQuoteUnavailableError';
  }
}

/** How long a send or a turn waits on core for an attached message. */
const QUOTE_TIMEOUT_MS = 5_000;

interface QuoteOptions {
  readonly timeoutMs?: number;
}

/** The attached message from core, or a rejection once core is too slow. */
function quote(
  request: QuoteRequest,
  commentId: string,
  timeoutMs = QUOTE_TIMEOUT_MS,
): Promise<{ text: string; bodyBytes?: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    quoteLiveShareCommentInDaemon(
      {
        projectId: request.projectId,
        entryId: request.worktreeId,
        chatId: request.chatId,
      },
      commentId,
    ),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('The attached message took too long to load.')),
        timeoutMs,
      );
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * At send: refuses a marker whose comment this chat doesn't have, or one in
 * a send that isn't a person's own. A send the daemon route takes is checked
 * by core-daemon itself, so main doesn't read the store for it (CAN-10172).
 */
export async function assertLiveShareQuoteAvailable(
  request: QuoteRequest & {
    readonly agentSent?: unknown;
    readonly initiationSource?: UsageInitiationSource;
  },
  options: QuoteOptions & {
    readonly daemonRoute?: boolean;
    /** A send already accepted: its message may be gone since; don't look. */
    readonly alreadyAccepted?: boolean;
  } = {},
): Promise<void> {
  const marker = parseLiveShareQuoteMarker(request.text);
  if (!marker) return;
  // The turn resolves a marker only for a person's own send; anything else
  // is refused here rather than losing its quote silently.
  if (!personSent(request))
    throw new LiveShareQuoteUnavailableError(
      'Only your own message can quote a message. Remove it and send again.',
    );
  if (marker.roomCommentIds.length > LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES)
    throw new LiveShareQuoteUnavailableError(
      `A message can attach at most ${LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES} room messages. Remove some and send again.`,
    );
  if (options.daemonRoute === true || options.alreadyAccepted === true) return;
  try {
    await Promise.all(
      marker.commentIds.map((commentId) =>
        quote(request, commentId, options.timeoutMs),
      ),
    );
  } catch {
    throw new LiveShareQuoteUnavailableError();
  }
}

/**
 * Only a person's own send: never an agent's, a hook's or an automation's.
 * Fails closed: a turn that doesn't say a person started it resolves no
 * marker. Composer and Portal sends always carry their source.
 */
function personSent(source: {
  readonly agentSent?: unknown;
  readonly initiationSource?: UsageInitiationSource;
}): boolean {
  return (
    source.agentSent === undefined &&
    (source.initiationSource === 'user' || source.initiationSource === 'portal')
  );
}

/** An error's operation code, wherever the error type keeps it. */
function errorCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  const payload: unknown =
    'payload' in error && typeof error.payload === 'object'
      ? error.payload
      : error;
  return typeof payload === 'object' && payload !== null && 'code' in payload
    ? payload.code
    : undefined;
}

/**
 * At the provider chokepoint: the attached message, wrapped by core, or
 * null without one. A comment deleted since the send (a queued message)
 * reads as a notice that it's gone, never as the owner's text.
 */
export async function resolveLiveShareQuoteContext(
  request: QuoteRequest & {
    readonly agentSent?: unknown;
    readonly initiationSource?: UsageInitiationSource;
  },
  options: QuoteOptions = {},
): Promise<LiveShareQuoteHiddenContext | null> {
  const marker = parseLiveShareQuoteMarker(request.text);
  if (!marker || !personSent(request)) return null;
  const resolved = await Promise.all(
    marker.commentIds
      .slice(0, LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES + 1)
      .map(async (commentId) => {
        const quoted = commentId === marker.quotedCommentId;
        try {
          return {
            ...(await quote(request, commentId, options.timeoutMs)),
            quoted,
          };
        } catch (error) {
          // Deleted since the send (a queued message), or unreadable now:
          // the agent learns only that it isn't available, and which.
          return {
            text: liveShareQuoteUnavailableNotice(
              errorCode(error) === LIVE_SHARE_COMMENT_ERROR_CODES.notFound
                ? 'deleted'
                : 'unavailable',
            ),
            bodyBytes: 0,
            quoted,
          };
        }
      }),
  );
  return { kind: 'live-share-quote', text: joinLiveShareAttached(resolved) };
}

/** Whether the turn's text names an attached message to resolve. */
export function carriesLiveShareQuote(text: string): boolean {
  return parseLiveShareQuoteMarker(text) !== null;
}
