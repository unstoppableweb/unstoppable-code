'use client';

import {
  createContext,
  type JSX,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ChatMessageAuthorProvider,
  type ChatMessageAuthorResolver,
} from '@canopy/ui-app';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import { CORE_CHAT_TURN_AUTHORS_MAX_IDS } from '@canopy/protocol/canopy-core';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { webCoreRequest } from './web-core-requests';
import {
  cloudChatLocalId,
  cloudExternalIdOf,
} from '@/lib/cloud-client/cloud-snapshot';
import type { OwnerSharedChatSummary } from './use-cloud-workspaces';

export interface SharedChatAuthor {
  readonly userId: string;
  readonly name: string;
  readonly image?: string;
}

interface SharedChatAuthorContextValue {
  readonly viewerId?: string;
  readonly revision: number;
  readonly get: (
    chatId: string,
    clientRequestId: string,
  ) => SharedChatAuthor | null | undefined;
  readonly request: (
    chatId: string,
    clientRequestId: string,
    createdAtMs: number,
  ) => void;
}

interface PendingAuthorLookup {
  readonly cacheKey: string;
  readonly clientRequestId: string;
  readonly fallbackAuthor?: SharedChatAuthor;
  readonly unknownOnMiss: boolean;
}

const SharedChatAuthorContext =
  createContext<SharedChatAuthorContextValue | null>(null);
const NEVER_VIEWER_AUTHORED = (): boolean => false;
const UNKNOWN_AUTHOR: SharedChatAuthor = {
  userId: 'unknown-shared-chat-author',
  name: 'Teammate',
};
const AUTHOR_RETRY_DELAYS_MS = [3_000, 7_000] as const;

export interface SharedChatAuthorProviderProps {
  readonly viewerId?: string;
  readonly sharedChatsById: Readonly<
    Record<
      string,
      {
        readonly containerId?: string;
        readonly owner: { readonly name: string; readonly image?: string };
        readonly sharedSince?: string | null;
      }
    >
  >;
  readonly ownerSharedChatsById: Readonly<
    Record<string, OwnerSharedChatSummary>
  >;
  readonly isViewerAuthoredRequest?: (clientRequestId: string) => boolean;
  /** The page's web core connection; null reads the route. */
  readonly webCore?: WebCoreConnection | null;
  readonly children: ReactNode;
}

/**
 * A batch's `{ authors }` body: over `core.chat.turn.authors.get` where the
 * web core serves it (CAN-6924), else from the route; `{}` when the route
 * refuses.
 */
export async function fetchTurnAuthors(
  webCore: WebCoreConnection | null,
  chatId: string,
  clientRequestIds: readonly string[],
): Promise<unknown> {
  if (webCore?.serves?.('core.chat.turn.authors.get') === true)
    return webCoreRequest(webCore, 'core.chat.turn.authors.get', {
      chatId,
      clientRequestIds,
    });
  const response = await fetchBackendUrl(
    `/cloud/chats/${encodeURIComponent(chatId)}/turn-authors?clientRequestId=${clientRequestIds
      .map(encodeURIComponent)
      .join(',')}`,
    { cache: 'no-store' },
  );
  return response.ok ? response.json() : {};
}

function readAuthorsResponse(
  value: unknown,
): Readonly<Record<string, SharedChatAuthor>> {
  if (typeof value !== 'object' || value === null || !('authors' in value)) {
    return {};
  }
  const authors = value.authors;
  if (typeof authors !== 'object' || authors === null) return {};
  const result: Record<string, SharedChatAuthor> = {};
  for (const [requestId, author] of Object.entries(authors)) {
    if (
      typeof author !== 'object' ||
      author === null ||
      !('userId' in author) ||
      typeof author.userId !== 'string' ||
      !('name' in author) ||
      typeof author.name !== 'string' ||
      ('image' in author &&
        author.image !== null &&
        typeof author.image !== 'string')
    ) {
      continue;
    }
    result[requestId] = {
      userId: author.userId,
      name: author.name,
      ...('image' in author && typeof author.image === 'string'
        ? { image: author.image }
        : {}),
    };
  }
  return result;
}

export function SharedChatAuthorProvider({
  viewerId,
  sharedChatsById,
  ownerSharedChatsById,
  isViewerAuthoredRequest = NEVER_VIEWER_AUTHORED,
  webCore = null,
  children,
}: SharedChatAuthorProviderProps): JSX.Element {
  const cache = useRef(new Map<string, SharedChatAuthor | null>());
  const pending = useRef(new Set<string>());
  const queuedByChat = useRef(
    new Map<string, Map<string, PendingAuthorLookup>>(),
  );
  const flushScheduled = useRef(false);
  const retryTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [revision, setRevision] = useState(0);
  useEffect(
    () => () => {
      for (const timer of retryTimers.current) clearTimeout(timer);
      retryTimers.current.clear();
    },
    [],
  );
  const get = useCallback((chatId: string, clientRequestId: string) => {
    const key = `${chatId}:${clientRequestId}`;
    if (cache.current.has(key)) return cache.current.get(key);
    return undefined;
  }, []);
  const lookupBatch = useCallback(
    async (
      chatId: string,
      requests: readonly PendingAuthorLookup[],
    ): Promise<void> => {
      let remaining = requests;
      for (let attempt = 0; remaining.length > 0; attempt += 1) {
        const requestIds = remaining.map((request) => request.clientRequestId);
        let authors: Readonly<Record<string, SharedChatAuthor>> = {};
        try {
          authors = readAuthorsResponse(
            await fetchTurnAuthors(
              webCore,
              cloudExternalIdOf(chatId),
              requestIds,
            ),
          );
        } catch {
          // Attribution can trail the live event; the bounded retry handles both
          // an absent row and a transient lookup failure.
        }

        const retryRequests: PendingAuthorLookup[] = [];
        const delay = AUTHOR_RETRY_DELAYS_MS[attempt];
        let cacheChanged = false;
        for (const request of remaining) {
          const resolved = authors[request.clientRequestId];
          if (resolved) {
            cache.current.set(
              request.cacheKey,
              resolved.userId === viewerId ? null : resolved,
            );
            pending.current.delete(request.cacheKey);
            cacheChanged = true;
            continue;
          }
          if (request.fallbackAuthor) {
            cache.current.set(request.cacheKey, request.fallbackAuthor);
            pending.current.delete(request.cacheKey);
            cacheChanged = true;
            continue;
          }
          if (request.unknownOnMiss) {
            if (cache.current.get(request.cacheKey) !== UNKNOWN_AUTHOR) {
              cache.current.set(request.cacheKey, UNKNOWN_AUTHOR);
              cacheChanged = true;
            }
          } else if (delay === undefined) {
            cache.current.set(request.cacheKey, null);
            cacheChanged = true;
          }
          if (delay === undefined) {
            pending.current.delete(request.cacheKey);
          } else {
            retryRequests.push(request);
          }
        }
        if (cacheChanged) setRevision((revision) => revision + 1);
        if (delay === undefined || retryRequests.length === 0) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            retryTimers.current.delete(timer);
            resolve();
          }, delay);
          retryTimers.current.add(timer);
        });
        remaining = retryRequests;
      }
    },
    [viewerId, webCore],
  );
  const request = useCallback(
    (chatId: string, clientRequestId: string, createdAtMs: number): void => {
      const normalizedChatId = cloudChatLocalId(cloudExternalIdOf(chatId));
      const sharedFrom = sharedChatsById[normalizedChatId];
      if (!sharedFrom && !ownerSharedChatsById[normalizedChatId]) return;
      const key = `${chatId}:${clientRequestId}`;
      const cached = cache.current.get(key);
      if (
        (cache.current.has(key) && cached !== UNKNOWN_AUTHOR) ||
        pending.current.has(key)
      ) {
        return;
      }
      if (isViewerAuthoredRequest(clientRequestId)) {
        cache.current.set(key, null);
        setRevision((current) => current + 1);
        return;
      }
      const sharedSinceMs =
        typeof sharedFrom?.sharedSince === 'string'
          ? Date.parse(sharedFrom.sharedSince)
          : Number.NaN;
      const predatesSharing =
        !Number.isFinite(sharedSinceMs) || createdAtMs < sharedSinceMs;
      const fallbackAuthor =
        sharedFrom && predatesSharing
          ? {
              userId: 'owner',
              name: sharedFrom.owner.name,
              ...(sharedFrom.owner.image
                ? { image: sharedFrom.owner.image }
                : {}),
            }
          : undefined;
      if (fallbackAuthor && Number.isFinite(sharedSinceMs)) {
        cache.current.set(key, fallbackAuthor);
        setRevision((revision) => revision + 1);
        return;
      }

      pending.current.add(key);
      const queuedForChat = queuedByChat.current.get(chatId) ?? new Map();
      queuedForChat.set(clientRequestId, {
        cacheKey: key,
        clientRequestId,
        ...(fallbackAuthor ? { fallbackAuthor } : {}),
        unknownOnMiss: sharedFrom !== undefined && !predatesSharing,
      });
      queuedByChat.current.set(chatId, queuedForChat);
      if (flushScheduled.current) return;
      flushScheduled.current = true;
      void Promise.resolve().then(() => {
        flushScheduled.current = false;
        const batches = [...queuedByChat.current.entries()];
        queuedByChat.current.clear();
        for (const [queuedChatId, queued] of batches) {
          const requests = [...queued.values()];
          for (
            let index = 0;
            index < requests.length;
            index += CORE_CHAT_TURN_AUTHORS_MAX_IDS
          ) {
            void lookupBatch(
              queuedChatId,
              requests.slice(index, index + CORE_CHAT_TURN_AUTHORS_MAX_IDS),
            );
          }
        }
      });
    },
    [
      isViewerAuthoredRequest,
      lookupBatch,
      ownerSharedChatsById,
      sharedChatsById,
    ],
  );
  const value = useMemo<SharedChatAuthorContextValue>(
    () => ({
      viewerId,
      get,
      request,
      revision,
    }),
    [get, request, revision, viewerId],
  );
  const messageResolver = useMemo<ChatMessageAuthorResolver>(() => {
    void revision;
    return {
      resolve: (message: RemoteControlChatMessage) => {
        const embedded = message.author;
        const embeddedForViewer =
          embedded && embedded.userId !== viewerId ? embedded : undefined;
        return (
          embeddedForViewer ??
          get(message.chatId, message.clientRequestId ?? '') ??
          undefined
        );
      },
      request: (message: RemoteControlChatMessage) => {
        if (message.clientRequestId) {
          request(message.chatId, message.clientRequestId, message.createdAtMs);
        }
      },
    };
  }, [get, request, revision, viewerId]);
  return (
    <SharedChatAuthorContext.Provider value={value}>
      <ChatMessageAuthorProvider resolver={messageResolver}>
        {children}
      </ChatMessageAuthorProvider>
    </SharedChatAuthorContext.Provider>
  );
}

export function useSharedChatAuthor(
  chatId: string,
  clientRequestId: string | undefined,
  embedded: SharedChatAuthor | undefined,
  occurredAt?: string,
): SharedChatAuthor | undefined {
  const context = useContext(SharedChatAuthorContext);
  const embeddedForViewer =
    embedded && embedded.userId !== context?.viewerId ? embedded : undefined;
  const cached = context
    ? context.get(chatId, clientRequestId ?? '')
    : undefined;
  useEffect(() => {
    if (!context || !clientRequestId || embedded !== undefined) return;
    context.request(
      chatId,
      clientRequestId,
      occurredAt === undefined ? Number.NaN : Date.parse(occurredAt),
    );
  }, [chatId, clientRequestId, context, embedded, occurredAt]);
  return embeddedForViewer ?? cached ?? undefined;
}
