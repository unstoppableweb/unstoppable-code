'use client';

import { useEffect, useRef } from 'react';
import { CHAT_PAGE } from '@/lib/account-api-contracts';
import {
  CHAT_ROUTE_NOTICE_PARAM,
  CHAT_UNAVAILABLE_NOTICE,
  isChatRoutePathname,
  parseChatRoutePathname,
} from '@/lib/chat-route';

/**
 * What the chat page hands the shell so the URL can follow the selection
 * (REG-3030). Absent means the host keeps the selection in the page only, as
 * the Remote-Control-only surface and isolated shells do.
 */
export interface ChatRouteHost {
  /** The page's live `usePathname()`. */
  readonly pathname: string | null;
  /**
   * The cloud chat `/chat/<chatId>` was loaded for, already resolved by the
   * server as one this account may open. `null` on `/chat`.
   */
  readonly initialChatId: string | null;
  /**
   * The shell state holds every chat this account can open, so a chat that
   * is missing from it is gone rather than still loading.
   */
  readonly settled: boolean;
}

/** A chat the shell can select: the task (worktree) and the tab within it. */
export interface ChatRouteTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly chatLocalId: string;
}

export interface ChatRouteSyncOptions {
  readonly host: ChatRouteHost | undefined;
  /**
   * The route the center currently shows: `/chat` for New Task (and for any
   * selection without a URL of its own, such as a Remote Control chat),
   * `/chat/<chatId>` for a cloud chat, `null` while nothing is decided yet.
   */
  readonly displayedPath: string | null;
  /** Leave the URL alone while an overlay covers the chat (archived view). */
  readonly paused: boolean;
  /**
   * Bumped by the shell for each selection the user makes. The next URL
   * change is then a new history entry; every other change replaces the
   * current one, so restores and fallbacks never add Back steps.
   */
  readonly userNavigationSeq: number;
  readonly resolveChat: (chatId: string) => ChatRouteTarget | null;
  readonly openChat: (target: ChatRouteTarget) => void;
  readonly openNewTask: () => void;
  readonly reportUnavailable: () => void;
}

/**
 * Keeps the shell's selection and the URL in step, both ways.
 *
 * - Selection → URL: when the center's route differs from the address bar,
 *   write it with `history.pushState` for a user's selection and
 *   `replaceState` for anything automatic. Next.js adopts both into
 *   `usePathname` without a navigation, so the page never remounts.
 * - URL → selection: Back, Forward, or a navigation that changes the pathname
 *   without the shell having caused it selects the chat the URL names, or
 *   opens New Task for `/chat`.
 * - A chat the URL names but the account cannot open (deleted since, or never
 *   visible) shows the unavailable notice and falls back to New Task. So does
 *   the server's `?notice=chat-unavailable` marker, which is then removed.
 */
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
  // A chat the URL names that the shell has not selected yet: the chat a
  // `/chat/<chatId>` load was resolved for, then whatever Back or Forward land
  // on. A ref, not state: it only gates the effects below, which read it in
  // declaration order within one commit, and it never changes what renders.
  const pendingChatIdRef = useRef<string | null>(host?.initialChatId ?? null);

  // The callbacks are fresh closures on every shell render; effects read the
  // latest ones rather than re-running for each.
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

  // The server's "that chat link could not be opened" marker: shown once, then
  // removed so a reload or a copied URL does not repeat it.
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

  // URL → selection: note the chat a pathname the shell did not write names,
  // then select it once the shell state carries it.
  const seenPathnameRef = useRef(pathname);
  useEffect(() => {
    if (!active) return;
    if (pathname !== null && seenPathnameRef.current !== pathname) {
      seenPathnameRef.current = pathname;
      const location = parseChatRoutePathname(pathname);
      // Next adopts `pushState` in a transition, so its pathname can trail the
      // address bar by a render; act only on the settled value. A pathname
      // equal to the displayed route is the shell's own write coming back.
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

  // Selection → URL.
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
    // Never rewrite a URL the chat surface does not own, such as the route a
    // navigation away is already committing.
    if (!isChatRoutePathname(current) || current === displayedPath) return;
    const href = `${displayedPath}${search}${hash}`;
    if (userNavigation) window.history.pushState(null, '', href);
    else window.history.replaceState(null, '', href);
  }, [active, displayedPath, paused, userNavigationSeq]);
}
