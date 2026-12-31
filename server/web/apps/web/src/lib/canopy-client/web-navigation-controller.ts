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

export function serializeNavigationLocation(
  location: NavigationLocation,
): string {
  return location.page === 'overview' ? '/' : '/chat';
}

export function parseNavigationLocation(pathname: string): NavigationLocation {
  return { page: isChatRoutePathname(pathname) ? 'main' : 'overview' };
}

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
