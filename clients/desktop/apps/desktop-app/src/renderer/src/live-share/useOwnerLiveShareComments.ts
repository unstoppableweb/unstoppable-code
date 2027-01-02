import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { LiveShareCommentSchema } from '@canopy/protocol/canopy-core';
import type { LiveShareComment } from '@canopy/protocol/canopy-core';
import type {
  LiveShareOwnerPerson,
  LiveSharePerson,
} from '@canopy/protocol/live-share';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  LIVE_SHARE_AGENT_TOKEN,
  liveShareAuthorIdentity,
  liveSharePersonIdentity,
  liveSharePresenceLine,
  liveShareRoomMessagesToAttach,
  type LiveShareRoomPerson,
} from '@canopy/ui-app/sharing';
import type { ChatMessage } from '@/stores/chat/types';
import { useChatStore } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useWorktreeNameForId } from '@/lib/worktreeNameForId';
import {
  mergeLiveShareComments,
  useLiveShareQuoteStore,
  type LiveShareCommentActions,
  type LiveSharePresenceLineEntry,
} from './live-share-comments';
import type {
  LiveShareRoomComposerValue,
  RoomPostRefusal,
} from './live-share-room-context';
import { useLiveShareOwnerAvailable } from './useLiveShareOwnerAvailable';
import { useOwnerLiveSharePeople } from './useOwnerLiveSharePeople';

const ResultSchema = z.union([
  z.object({ ok: z.literal(true), comments: z.array(LiveShareCommentSchema) }),
  z.object({ ok: z.literal(false) }),
]);

const CreateResultSchema = z.union([
  z.object({ ok: z.literal(true), comment: LiveShareCommentSchema }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);

const NONE: readonly LiveShareComment[] = [];
const NO_LINES: readonly LiveSharePresenceLineEntry[] = [];

const MAX_PRESENCE_LINES = 50;

const OWNER_REREAD_DELAY_MS = 500;

function postRefusal(reason: string): RoomPostRefusal {
  return {
    ok: false,
    message:
      reason === 'tooLarge'
        ? 'That message is too long.'
        : reason === 'rateLimited'
          ? 'Too many messages. Try again in a minute.'
          : reason === 'chatFull'
            ? "This chat can't take more messages."
            : "Your message couldn't be sent. Try again.",
  };
}

function roomPeople(
  people: readonly LiveShareOwnerPerson[],
  chatId: string,
  chatTitle: (chatId: string) => string | null,
): LiveShareRoomPerson[] {
  return people
    .filter((person) => !person.invited)
    .map((person): LiveShareRoomPerson => {
      const chats = person.chatIds ?? [];
      const here = person.viewing && chats.includes(chatId);
      const other = person.viewing ? chats.find((id) => id !== chatId) : null;
      return {
        id: person.viewerId,
        identity: liveSharePersonIdentity(person),
        where: here ? 'here' : other ? 'elsewhere' : 'away',
        ...(other && !here && { chatTitle: chatTitle(other) }),
      };
    });
}

export function useOwnerLiveShareComments(
  scope: { readonly projectId: string; readonly worktreeId: string } | null,
  chatId: string | undefined,
  messages: ChatMessage[],
  olderNotLoaded = false,
): {
  readonly messages: ChatMessage[];
  readonly actions: LiveShareCommentActions | null;
  readonly people: readonly LiveSharePerson[];
  readonly room: LiveShareRoomComposerValue | null;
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

  const ownerPeople = useOwnerLiveSharePeople(
    projectId,
    entryId,
    chat !== null,
  );
  const tabs = useChatStore((state) =>
    projectId !== undefined && entryId !== undefined
      ? state.worktreeChats[`${projectId}/${entryId}`]?.tabs
      : undefined,
  );
  const projects = useProjectsStore((state) => state.projects);
  const worktreeName = useWorktreeNameForId({
    projects,
    projectId,
    worktreeId: entryId ?? '',
  });
  const people = useMemo(
    () =>
      chat === null
        ? []
        : roomPeople(ownerPeople, chat.chatId, (id) => {
            const title = tabs?.find((tab) => tab.id === id)?.title?.trim();
            return title ? title : null;
          }),
    [chat, ownerPeople, tabs],
  );

  const [lines, setLines] =
    useState<readonly LiveSharePresenceLineEntry[]>(NO_LINES);
  const lastHere = useRef<{
    chatId: string;
    names: ReadonlyMap<string, string>;
  } | null>(null);
  useEffect(() => {
    if (chat === null) {
      lastHere.current = null;
      setLines(NO_LINES);
      return;
    }
    const here = new Map(
      people
        .filter((person) => person.where === 'here')
        .map((person) => [person.id, person.identity.displayName]),
    );
    const previous = lastHere.current;
    lastHere.current = { chatId: chat.chatId, names: here };
    if (previous === null || previous.chatId !== chat.chatId) {
      setLines(NO_LINES);
      return;
    }
    const joined = [...here]
      .filter(([id]) => !previous.names.has(id))
      .map(([, name]) => name);
    const left = [...previous.names]
      .filter(([id]) => !here.has(id))
      .map(([, name]) => name);
    const text = liveSharePresenceLine(joined, left);
    if (text === null) return;
    const at = Date.now();
    setLines((current) =>
      [...current, { lineId: `${at}:${current.length}`, text, at }].slice(
        -MAX_PRESENCE_LINES,
      ),
    );
  }, [chat, people]);

  const bubblePeople = ownerPeople;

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
      sendToAgent: (block): void => {
        void useChatStore
          .getState()
          .sendMessage(
            `${LIVE_SHARE_AGENT_TOKEN} ${block.body}`,
            [],
            {
              projectId: chat.projectId,
              worktreeId: chat.entryId,
              chatId: chat.chatId,
            },
            'typed',
            { initiationSource: 'user' },
          )
          .catch((error: unknown) => {
            reportClientAppError(error, { source: 'live-share-send-to-agent' });
          });
      },
      owner: { image: null, reading: true },
      readerName: null,
    };
  }, [chat, comments]);

  const lastAgentReplyAt = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === 'assistant') return message.timestamp;
    }
    return null;
  }, [messages]);
  const attachable = useMemo(
    () =>
      liveShareRoomMessagesToAttach(
        comments.map((comment) => ({
          commentId: comment.commentId,
          createdAt: Date.parse(comment.createdAt),
          body: comment.body,
          author:
            comment.byOwner === true
              ? liveShareAuthorIdentity([], comment.authorName, false)
              : liveShareAuthorIdentity(
                  bubblePeople,
                  comment.authorName,
                  comment.authorRemoved,
                ),
        })),
        lastAgentReplyAt,
      ),
    [bubblePeople, comments, lastAgentReplyAt],
  );

  const room = useMemo((): LiveShareRoomComposerValue | null => {
    if (chat === null || people.length === 0) return null;
    return {
      chatId: chat.chatId,
      people,
      entryName: worktreeName.trim() === '' ? null : worktreeName,
      attachable,
      post: async (body) => {
        try {
          const parsed = CreateResultSchema.safeParse(
            await window.api.liveShare.ownerComments({
              type: 'createComment',
              chat,
              commentId: crypto.randomUUID(),
              body,
            }),
          );
          if (!parsed.success) return postRefusal('failed');
          if (!parsed.data.ok) return postRefusal(parsed.data.reason);
          const created = parsed.data.comment;
          setComments((current) =>
            current.some((comment) => comment.commentId === created.commentId)
              ? current
              : [...current, created],
          );
          return { ok: true };
        } catch (error) {
          reportClientAppError(error, { source: 'live-share-owner-post' });
          return postRefusal('failed');
        }
      },
    };
  }, [attachable, chat, people, worktreeName]);

  const merged = useMemo(
    () =>
      mergeLiveShareComments(messages, comments, {
        olderNotLoaded,
        presence: lines,
      }),
    [comments, lines, messages, olderNotLoaded],
  );
  return { messages: merged, actions, people: bubblePeople, room };
}
