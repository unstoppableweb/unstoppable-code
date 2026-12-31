import { CanopyOperationError } from '@canopy/core-runtime';
import type { LiveShareQuotes } from '@canopy/core-runtime/node/live-share';
import { LIVE_SHARE_COMMENT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import {
  LIVE_SHARE_QUOTE_REFUSED_MESSAGE,
  LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES,
  joinLiveShareAttached,
  liveShareQuoteUnavailableNotice,
  parseLiveShareQuoteMarker,
} from '@canopy/protocol/untrusted-quote';

export type DaemonLiveShareQuotes = LiveShareQuotes;

export const LIVE_SHARE_QUOTE_TIMEOUT_MS = 5_000;

interface QuoteTarget {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly text: string;
}

function errorCode(error: unknown): unknown {
  return error instanceof CanopyOperationError ? error.payload.code : undefined;
}

function quoteIn(
  quotes: DaemonLiveShareQuotes,
  target: QuoteTarget,
  commentId: string,
  timeoutMs: number,
): Promise<{ readonly text: string; readonly bodyBytes?: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quoted = quotes.quote(
    {
      projectId: target.scope.projectId,
      entryId: target.scope.worktreeId,
      chatId: target.chatId,
    },
    commentId,
  );
  quoted.catch(() => undefined);
  return Promise.race([
    quoted,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('The quoted message took too long to load.')),
        timeoutMs,
      );
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function assertSendLiveShareQuote(
  quotes: DaemonLiveShareQuotes | undefined,
  target: QuoteTarget,
  timeoutMs = LIVE_SHARE_QUOTE_TIMEOUT_MS,
): Promise<void> {
  const marker = parseLiveShareQuoteMarker(target.text);
  if (!marker) return;
  if (marker.roomCommentIds.length > LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: LIVE_SHARE_COMMENT_ERROR_CODES.tooLarge,
      message: `A message can attach at most ${LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES} room messages. Remove some and send again.`,
      retry: { kind: 'never' },
    });
  try {
    if (!quotes) throw new Error('No live share comment store is composed.');
    const store = quotes;
    await Promise.all(
      marker.commentIds.map((commentId) =>
        quoteIn(store, target, commentId, timeoutMs),
      ),
    );
  } catch (error) {
    const missing =
      errorCode(error) === LIVE_SHARE_COMMENT_ERROR_CODES.notFound;
    throw new CanopyOperationError(
      {
        kind: missing ? 'failed_precondition' : 'unavailable',
        code: missing
          ? LIVE_SHARE_COMMENT_ERROR_CODES.notFound
          : LIVE_SHARE_COMMENT_ERROR_CODES.storeUnavailable,
        message: LIVE_SHARE_QUOTE_REFUSED_MESSAGE,
        retry: { kind: 'never' },
      },
      error,
    );
  }
}

export async function resolveLaunchLiveShareQuote(
  quotes: DaemonLiveShareQuotes | undefined,
  target: QuoteTarget,
  timeoutMs = LIVE_SHARE_QUOTE_TIMEOUT_MS,
): Promise<string | null> {
  const marker = parseLiveShareQuoteMarker(target.text);
  if (!marker) return null;
  const resolved = await Promise.all(
    marker.commentIds
      .slice(0, LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES + 1)
      .map(async (commentId) => {
        const quoted = commentId === marker.quotedCommentId;
        try {
          if (!quotes)
            throw new Error('No live share comment store is composed.');
          return {
            ...(await quoteIn(quotes, target, commentId, timeoutMs)),
            quoted,
          };
        } catch (error) {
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
  return joinLiveShareAttached(resolved);
}
