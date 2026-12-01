import type { SmartLinkPlatform } from './platform';

/** Where a resolved smart link sends the visitor. */
export type SmartLinkTarget =
  | 'app-store'
  | 'play-store'
  | 'desktop-app'
  | 'website';

/** Every destination one link can route to. Only `webUrl` is required. */
export interface SmartLinkDestinations {
  /** Website destination, and the fallback for every other target. */
  readonly webUrl: string;
  readonly appStoreUrl?: string | null;
  readonly playStoreUrl?: string | null;
  /**
   * Desktop app deep link. Only a client can tell whether it opened, so a
   * `desktop-app` route always carries the website as its fallback.
   */
  readonly desktopDeepLink?: string | null;
}

export type SmartLinkRoute =
  | {
      readonly target: 'app-store' | 'play-store' | 'website';
      readonly url: string;
    }
  | {
      readonly target: 'desktop-app';
      readonly url: string;
      readonly fallbackUrl: string;
    };

function present(value: string | null | undefined): value is string {
  return value !== undefined && value !== null && value.length > 0;
}

/**
 * The generic smart-link decision, shared by the `/go/<key>` route and the
 * desktop 1-click CTAs: try the platform's app destination, and fall back to
 * the website whenever the platform is unknown or has no destination.
 */
export function resolveSmartLinkRoute(
  platform: SmartLinkPlatform,
  destinations: SmartLinkDestinations,
): SmartLinkRoute {
  if (platform === 'ios' && present(destinations.appStoreUrl)) {
    return { target: 'app-store', url: destinations.appStoreUrl };
  }
  if (platform === 'android' && present(destinations.playStoreUrl)) {
    return { target: 'play-store', url: destinations.playStoreUrl };
  }
  if (platform === 'desktop' && present(destinations.desktopDeepLink)) {
    return {
      target: 'desktop-app',
      url: destinations.desktopDeepLink,
      fallbackUrl: destinations.webUrl,
    };
  }
  return { target: 'website', url: destinations.webUrl };
}
