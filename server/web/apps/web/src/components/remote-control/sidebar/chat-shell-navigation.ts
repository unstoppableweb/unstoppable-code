/**
 * Navigation into the chat shell from the rail (CAN-2989).
 *
 * `/chat` and `/chat/<chatId>` render one chat shell, which follows the URL
 * (`use-chat-route-sync.ts`). Moving between them by history entry keeps that
 * shell mounted; a Next navigation between the two page segments would remount
 * it and reload every open chat. From any other route there is no shell to
 * keep, so it is an ordinary navigation.
 */
import { isChatRoutePathname } from '@/lib/chat-route';

interface ChatShellRouter {
  push(href: string): void;
}

/** Browser only. `href` is a same-origin path, optionally with a query. */
export function navigateToChatRoute(
  router: ChatShellRouter,
  href: string,
): void {
  const { pathname, search } = window.location;
  if (!isChatRoutePathname(pathname)) {
    router.push(href);
    return;
  }
  // Selecting what is already shown adds no history entry.
  if (href === pathname || href === `${pathname}${search}`) return;
  window.history.pushState(null, '', href);
}
