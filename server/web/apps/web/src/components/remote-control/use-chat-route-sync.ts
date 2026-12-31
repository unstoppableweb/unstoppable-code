'use client';

import { useEffect, useRef } from 'react';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import {
  CHAT_ROUTE_NOTICE_PARAM,
  CHAT_UNAVAILABLE_NOTICE,
  isChatRoutePathname,
  parseChatRoutePathname,
} from '@/lib/chat-route';

export interface ChatRouteHost {
  readonly pathname: string | null;
  readonly initialChatId: string | null;
  readonly settled: boolean;
}

export interface ChatRouteTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly chatLocalId: string;
}

export interface ChatRouteSyncOptions {
  readonly host: ChatRouteHost | undefined;
  readonly displayedPath: string | null;
  readonly paused: boolean;
  readonly userNavigationSeq: number;
  readonly resolveChat: (chatId: string) => ChatRouteTarget | null;
  readonly openChat: (target: ChatRouteTarget) => void;
  readonly openNewTask: () => void;
  readonly reportUnavailable: () => void;
}

export function useChatRouteSync({
  host,
  displayedPath,
  paused,
  userNavigationSeq,
  resolveChat,
  openChat,
  openNewTask,
  reportUnavailable,
}: ChatRouteSyncOptions): void {
  const active = host !== undefined;
  const pathname = host?.pathname ?? null;
  const settled = host?.settled ?? false;
  const pendingChatIdRef = useRef<string | null>(host?.initialChatId ?? null);

  const latest = useRef({
    displayedPath,
    openChat,
    openNewTask,
    reportUnavailable,
  });
  useEffect(() => {
    latest.current = {
      displayedPath,
      openChat,
      openNewTask,
      reportUnavailable,
    };
  });

  useEffect(() => {
    if (!active) return;
    const url = new URL(window.location.href);
    if (
      url.searchParams.get(CHAT_ROUTE_NOTICE_PARAM) !== CHAT_UNAVAILABLE_NOTICE
    )
      return;
    url.searchParams.delete(CHAT_ROUTE_NOTICE_PARAM);
    window.history.replaceState(
      null,
      '',
      `${url.pathname}${url.search}${url.hash}`,
    );
    latest.current.reportUnavailable();
  }, [active]);

  const seenPathnameRef = useRef(pathname);
  useEffect(() => {
    if (!active) return;
    if (pathname !== null && seenPathnameRef.current !== pathname) {
      seenPathnameRef.current = pathname;
      const location = parseChatRoutePathname(pathname);
      if (
        location !== null &&
        window.location.pathname === pathname &&
        pathname !== latest.current.displayedPath
      ) {
        if (location.kind === 'chat') {
          pendingChatIdRef.current = location.chatId;
        } else {
          pendingChatIdRef.current = null;
          latest.current.openNewTask();
        }
      }
    }

    const pendingChatId = pendingChatIdRef.current;
    if (pendingChatId === null) return;
    const target = resolveChat(pendingChatId);
    if (target !== null) {
      pendingChatIdRef.current = null;
      latest.current.openChat(target);
      return;
    }
    if (!settled) return;
    pendingChatIdRef.current = null;
    latest.current.reportUnavailable();
    window.history.replaceState(null, '', CHAT_PAGE);
    latest.current.openNewTask();
  }, [active, pathname, resolveChat, settled]);

  const consumedSeqRef = useRef(userNavigationSeq);
  useEffect(() => {
    const userNavigation = consumedSeqRef.current !== userNavigationSeq;
    consumedSeqRef.current = userNavigationSeq;
    if (
      !active ||
      paused ||
      pendingChatIdRef.current !== null ||
      displayedPath === null
    )
      return;
    const { pathname: current, search, hash } = window.location;
    if (!isChatRoutePathname(current) || current === displayedPath) return;
    const href = `${displayedPath}${search}${hash}`;
    if (userNavigation) window.history.pushState(null, '', href);
    else window.history.replaceState(null, '', href);
  }, [active, displayedPath, paused, userNavigationSeq]);
}
