import { isChatRoutePathname } from '@/lib/chat-route';

interface ChatShellRouter {
  push(href: string): void;
}

export function navigateToChatRoute(
  router: ChatShellRouter,
  href: string,
): void {
  const { pathname, search } = window.location;
  if (!isChatRoutePathname(pathname)) {
    router.push(href);
    return;
  }
  if (href === pathname || href === `${pathname}${search}`) return;
  window.history.pushState(null, '', href);
}
