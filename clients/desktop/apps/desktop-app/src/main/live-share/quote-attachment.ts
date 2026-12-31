import type {
  ChatSendMessageRequest,
  UsageInitiationSource,
} from '@canopy/desktop-shared/types';
import {
  LIVE_SHARE_QUOTE_REFUSED_MESSAGE,
  LIVE_SHARE_ROOM_ATTACH_MAX_MESSAGES,
  parseLiveShareQuoteMarker,
} from '@canopy/protocol/untrusted-quote';
import { quoteLiveShareCommentInDaemon } from '../canopy-runtime/daemon-live-share-comment-route';

type QuoteRequest = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'text'
>;

export class LiveShareQuoteUnavailableError extends Error {
  constructor(message = LIVE_SHARE_QUOTE_REFUSED_MESSAGE) {
    super(message);
    this.name = 'LiveShareQuoteUnavailableError';
  }
}

const QUOTE_TIMEOUT_MS = 5_000;

interface QuoteOptions {
  readonly timeoutMs?: number;
}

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

export async function assertLiveShareQuoteAvailable(
  request: QuoteRequest & {
    readonly agentSent?: unknown;
    readonly initiationSource?: UsageInitiationSource;
  },
  options: QuoteOptions & {
    readonly daemonRoute?: boolean;
    readonly alreadyAccepted?: boolean;
  } = {},
): Promise<void> {
  const marker = parseLiveShareQuoteMarker(request.text);
  if (!marker) return;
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

function personSent(source: {
  readonly agentSent?: unknown;
  readonly initiationSource?: UsageInitiationSource;
}): boolean {
  return (
    source.agentSent === undefined &&
    (source.initiationSource === 'user' || source.initiationSource === 'portal')
  );
}

export function carriesLiveShareQuote(text: string): boolean {
  return parseLiveShareQuoteMarker(text) !== null;
}
