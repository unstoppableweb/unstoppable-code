import type { SmartLinkPlatform } from './platform';

export type SmartLinkTarget =
  | 'app-store'
  | 'play-store'
  | 'desktop-app'
  | 'website';

export interface SmartLinkDestinations {
  readonly webUrl: string;
  readonly appStoreUrl?: string | null;
  readonly playStoreUrl?: string | null;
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
