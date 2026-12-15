import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { LiveShareCommentSchema } from '@canopy/protocol/canopy-core';
import type { LiveShareComment } from '@canopy/protocol/canopy-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { ChatMessage } from '@/stores/chat/types';
import {
  mergeLiveShareComments,
  useLiveShareQuoteStore,
  type LiveShareCommentActions,
} from './live-share-comments';
import { useLiveShareOwnerAvailable } from './useLiveShareOwnerAvailable';

const ResultSchema = z.union([
  z.object({ ok: z.literal(true), comments: z.array(LiveShareCommentSchema) }),
  z.object({ ok: z.literal(false) }),
]);

const NONE: readonly LiveShareComment[] = [];

/** How long the owner's chat waits to read its comments again after a change. */
const OWNER_REREAD_DELAY_MS = 500;

/**
 * What viewers wrote in one of the owner's chats (CAN-10119), read from the
 * host's comment store again whenever main says the chat's comments changed.
 * Only while this window may share (the owner's `canopy-live-share` on and
 * this computer shown); otherwise nothing is read.
 */
export function useOwnerLiveShareComments(
  scope: { readonly projectId: string; readonly worktreeId: string } | null,
  chatId: string | undefined,
  messages: ChatMessage[],
  /** The chat has older pages than `messages` holds. */
  olderNotLoaded = false,
): {
  readonly messages: ChatMessage[];
  readonly actions: LiveShareCommentActions | null;
} {
  const available = useLiveShareOwnerAvailable();
  const [comments, setComments] = useState<readonly LiveShareComment[]>(NONE);
  const projectId = scope?.projectId;
  const entryId = scope?.worktreeId;
  const chat = useMemo(
    () =>
      available &&
      projectId !== undefined &&
      entryId !== undefined &&
      chatId !== undefined
        ? { projectId, entryId, chatId }
        : null,
    [available, chatId, entryId, projectId],
  );

  useEffect(() => {
    setComments(NONE);
    if (chat === null) return undefined;
    let cancelled = false;
    let reading = 0;
    const read = (): void => {
      const attempt = ++reading;
      void window.api.liveShare
        .ownerComments({ type: 'comments', chat })
        .then((result) => {
          if (cancelled || attempt !== reading) return;
          const parsed = ResultSchema.safeParse(result);
          if (parsed.success && parsed.data.ok)
            setComments(
              parsed.data.comments.length > 0 ? parsed.data.comments : NONE,
            );
        })
        .catch((error: unknown) => {
          reportClientAppError(error, { source: 'live-share-owner-comments' });
        });
    };
    read();
    // A burst of viewer messages reads the chat's comments once.
    let pending: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = window.api.liveShare.onEvent((event) => {
      if (
        event.type !== 'ownerCommentsChanged' ||
        event.chatId !== chat.chatId ||
        pending !== null
      )
        return;
      pending = setTimeout(() => {
        pending = null;
        read();
      }, OWNER_REREAD_DELAY_MS);
    });
    return (): void => {
      cancelled = true;
      if (pending !== null) clearTimeout(pending);
      unsubscribe();
    };
  }, [chat]);

  const actions = useMemo((): LiveShareCommentActions | null => {
    if (chat === null) return null;
    return {
      quotedAuthor: (commentId): string | null =>
        comments.find((comment) => comment.commentId === commentId)
          ?.authorName ?? null,
      attach: (block): void =>
        useLiveShareQuoteStore.getState().attach(chat.chatId, {
          commentId: block.commentId,
          authorName: block.authorName,
        }),
      remove: (block): void => {
        void window.api.liveShare
          .ownerComments({
            type: 'deleteComment',
            chat,
            commentId: block.commentId,
          })
          .catch((error: unknown) => {
            reportClientAppError(error, {
              source: 'live-share-owner-comments',
            });
          });
      },
    };
  }, [chat, comments]);

  const merged = useMemo(
    () => mergeLiveShareComments(messages, comments, { olderNotLoaded }),
    [comments, messages, olderNotLoaded],
  );
  return { messages: merged, actions };
}
