import type {
  NavigationController,
  NavigationLocation,
  NavigationUnsubscribe,
} from '@canopy/app-core';
import { isChatRoutePathname } from '@/lib/chat-route';

export interface WebNavigationControllerOptions {
  readonly pathname: string;
  readonly push: (href: string) => void;
}

/**
 * The Chat tab owns Workspaces; Home is the global web landing route.
 *
 * `/portal` is deliberately NOT emitted or recognized here (REG-2785): it only
 * survives as a permanent redirect, so serializing it would cost a 308 hop and
 * parsing `/chat` as anything but `main` would leave `current` wrong — which
 * silently no-ops `navigate({ page: 'overview' })` through the equality guard.
 */
export function serializeNavigationLocation(
  location: NavigationLocation,
): string {
  return location.page === 'overview' ? '/' : '/chat';
}

/**
 * Map the only two web-actionable shared destinations onto real Next routes.
 * `/chat` and a chat's own `/chat/<chatId>` (REG-3030) are both the Chat tab.
 */
export function parseNavigationLocation(pathname: string): NavigationLocation {
  return { page: isChatRoutePathname(pathname) ? 'main' : 'overview' };
}

/**
 * Next-aware navigation adapter. The host supplies `router.push`; this module
 * deliberately never mutates `history` directly, so the URL and rendered RSC
 * tree cannot diverge. A controller is scoped to one pathname render.
 */
export function createWebNavigationController({
  pathname,
  push,
}: WebNavigationControllerOptions): NavigationController {
  let current = parseNavigationLocation(pathname);
  const listeners = new Set<(location: NavigationLocation) => void>();

  return {
    get current(): NavigationLocation {
      return current;
    },
    navigate(location: NavigationLocation): void {
      if (location.page === current.page) return;
      current = { page: location.page };
      push(serializeNavigationLocation(location));
      for (const listener of listeners) listener(current);
    },
    subscribe(
      listener: (location: NavigationLocation) => void,
    ): NavigationUnsubscribe {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}
