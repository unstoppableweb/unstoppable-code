'use client';

import { useEffect, useRef, useState } from 'react';
import {
  dispatchRemoteControlChatHistoryRequest,
  type RemoteControlChatHistoryRequestInput,
  type RemoteControlCommandSender,
} from '@/lib/remote-control/state-mutation-service';

export const REMOTE_CONTROL_CHAT_HISTORY_DEBOUNCE_MS = 150;

export interface UseChatHistoryOptions {
  sessionId: string | null;
  chatId: string | null | undefined;
  scope: 'worktree' | 'standalone';
  workspaceLocalId?: string;
  worktreeLocalId?: string;
  projectLocalId?: string;
  hasCachedMessages: boolean;
  commandsDisabled: boolean;
  send: RemoteControlCommandSender;
}

export interface UseChatHistoryResult {
  loading: boolean;
}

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
