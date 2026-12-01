'use client';

import { useEffect, useRef, useState } from 'react';
import {
  dispatchRemoteControlChatHistoryRequest,
  type RemoteControlChatHistoryRequestInput,
  type RemoteControlCommandSender,
} from '@/lib/remote-control/state-mutation-service';

/**
 * Debounce window between flipping the active chat tab and firing the
 * `portal.state.request`. Mirrors the broader `useRemoteControlStateRequest`
 * debounce so rapid keyboard navigation across the chat tab bar does not
 * stampede local Canopy with redundant snapshot fetches.
 */
export const REMOTE_CONTROL_CHAT_HISTORY_DEBOUNCE_MS = 150;

export interface UseChatHistoryOptions {
  /** Active portal session id — disables the hook when null. */
  sessionId: string | null;
  /**
   * Local id of the chat thread the user has selected. `null`/`undefined`
   * disables the fetch (e.g. before a tab is selected or while the user
   * has the New Chat affordance open).
   */
  chatId: string | null | undefined;
  /**
   * Discriminates the wire shape: worktree chats need workspace+worktree
   * identifiers, standalone chats need just the chat id.
   */
  scope: 'worktree' | 'standalone';
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  /** Owning standalone-chat project id, when known. */
  projectLocalId?: string;
  /**
   * Whether the chat already has cached messages locally. When true, the
   * hook still re-fetches the first time the chatId is selected (so the
   * transcript is fresh after a session resume) but does not surface the
   * `loading` skeleton — the cached messages can render immediately.
   */
  hasCachedMessages: boolean;
  /** True when the connection state forbids issuing commands. */
  commandsDisabled: boolean;
  send: RemoteControlCommandSender;
}

export interface UseChatHistoryResult {
  /**
   * True while the active chat is being fetched for the first time *and*
   * no cached messages are available yet. Render a skeleton/spinner in
   * the transcript region when this is true so the user sees feedback
   * during the round-trip.
   */
  loading: boolean;
}

/**
 * Pure decision: given the dedupe Set, current session, and active chat,
 * produce a request input the hook should dispatch (or null when nothing
 * should fire). Exported for direct unit testing without React.
 */
export function decideChatHistoryRequest(input: {
  fetched: Set<string>;
  sessionId: string | null;
  chatId: string | null | undefined;
  scope: 'worktree' | 'standalone';
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  projectLocalId?: string;
  commandsDisabled: boolean;
}): {
  cacheKey: string;
  request: RemoteControlChatHistoryRequestInput;
} | null {
  if (!input.sessionId) return null;
  if (!input.chatId) return null;
  const cacheSuffix = input.commandsDisabled ? '|cached' : '';

  if (input.scope === 'worktree') {
    if (!input.workspaceLocalId || !input.worktreeLocalId) return null;
    const cacheKey = `${input.sessionId}|w|${input.workspaceLocalId}|${input.worktreeLocalId}|${input.chatId}${cacheSuffix}`;
    if (input.fetched.has(cacheKey)) return null;
    return {
      cacheKey,
      request: {
        workspaceLocalId: input.workspaceLocalId,
        worktreeLocalId: input.worktreeLocalId,
        chatLocalId: input.chatId,
      },
    };
  }

  const cacheKey = `${input.sessionId}|s|${input.chatId}${cacheSuffix}`;
  if (input.fetched.has(cacheKey)) return null;
  return {
    cacheKey,
    request: {
      standaloneChatLocalId: input.chatId,
      ...(input.projectLocalId ? { projectLocalId: input.projectLocalId } : {}),
    },
  };
}

/**
 * Lazy-load driver for chat transcripts. Watches the active `chatId` and
 * fires a single `portal.state.request` per `(sessionId, scope, chatId)`
 * the user actually visits. Repeated selections of an already-fetched
 * chat are no-ops so re-clicking a tab does not refire — the cached
 * `state.chatMessages` rows render immediately.
 *
 * The dedupe Set resets on `sessionId` change so a re-pair (fresh
 * session) starts with a clean cache. Failed dispatches drop the entry
 * so the user can retry by re-clicking the tab.
 *
 * Returns `{ loading }` so the consumer can render a skeleton or
 * spinner inside the transcript region while the first fetch is in
 * flight and no cached messages are available yet.
 */
export function useChatHistory(
  options: UseChatHistoryOptions,
): UseChatHistoryResult {
  const {
    sessionId,
    chatId,
    scope,
    workspaceLocalId,
    worktreeLocalId,
    projectLocalId,
    hasCachedMessages,
    commandsDisabled,
    send,
  } = options;

  const fetchedRef = useRef<Set<string>>(new Set());
  const lastSessionRef = useRef<string | null>(null);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);

  useEffect(() => {
    if (lastSessionRef.current !== sessionId) {
      lastSessionRef.current = sessionId;
      fetchedRef.current = new Set();
      setLoadingKey(null);
    }
  }, [sessionId]);

  useEffect(() => {
    const decision = decideChatHistoryRequest({
      fetched: fetchedRef.current,
      sessionId,
      chatId,
      scope,
      workspaceLocalId,
      worktreeLocalId,
      projectLocalId,
      commandsDisabled,
    });
    if (!decision) return;

    const debounceTimer = setTimeout(() => {
      fetchedRef.current.add(decision.cacheKey);
      setLoadingKey(decision.cacheKey);
      void dispatchRemoteControlChatHistoryRequest({
        send,
        request: decision.request,
      })
        .then((dispatched) => {
          if (!dispatched) {
            fetchedRef.current.delete(decision.cacheKey);
          }
          setLoadingKey((current) =>
            current === decision.cacheKey ? null : current,
          );
        })
        .catch(() => {
          fetchedRef.current.delete(decision.cacheKey);
          setLoadingKey((current) =>
            current === decision.cacheKey ? null : current,
          );
        });
    }, REMOTE_CONTROL_CHAT_HISTORY_DEBOUNCE_MS);

    return (): void => {
      clearTimeout(debounceTimer);
    };
  }, [
    sessionId,
    chatId,
    scope,
    workspaceLocalId,
    worktreeLocalId,
    projectLocalId,
    commandsDisabled,
    send,
  ]);

  // Build the current-decision key so we only surface `loading` while the
  // *active* chat is in flight. A stale request that finishes after the
  // user navigated away should not flash the skeleton on the new tab.
  let currentKey: string | null = null;
  if (sessionId && chatId) {
    if (
      scope === 'worktree' &&
      typeof workspaceLocalId === 'string' &&
      typeof worktreeLocalId === 'string'
    ) {
      currentKey = `${sessionId}|w|${workspaceLocalId}|${worktreeLocalId}|${chatId}${commandsDisabled ? '|cached' : ''}`;
    } else if (scope === 'standalone') {
      currentKey = `${sessionId}|s|${chatId}${commandsDisabled ? '|cached' : ''}`;
    }
  }

  const loading =
    !hasCachedMessages && loadingKey !== null && loadingKey === currentKey;

  return { loading };
}
