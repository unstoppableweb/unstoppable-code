'use client';

import { useCallback, useRef } from 'react';
import type { SmartLinkRoute } from '@/lib/smart-links/resolve';
import {
  defaultDesktopLaunchNavigate,
  useDesktopLaunchProbe,
  type DesktopLaunchNavigate,
} from './use-desktop-launch-probe';

export interface SmartLinkLaunchOptions {
  /**
   * Runs with the route's website fallback when a desktop deep link evidently
   * did not open. Whether to navigate there is the caller's decision.
   */
  readonly onFallback: (fallbackUrl: string) => void;
  /** See `DesktopLaunchProbeOptions.cancelOnInteraction`. */
  readonly cancelOnInteraction: boolean;
  readonly navigate?: DesktopLaunchNavigate;
}

/**
 * Client half of the generic smart-link layer (GRO-224): follows a route from
 * `resolveSmartLinkRoute`. A `desktop-app` route is attempted through the
 * launch probe, the only way to learn whether an installed app took the link,
 * and reports its website fallback when it did not. Every other route (a store
 * listing or the website) is a plain navigation.
 */
export function useSmartLinkLaunch({
  onFallback,
  cancelOnInteraction,
  navigate = defaultDesktopLaunchNavigate,
}: SmartLinkLaunchOptions): (route: SmartLinkRoute) => void {
  const fallbackUrlRef = useRef<string | null>(null);
  const { attempt } = useDesktopLaunchProbe({
    onLaunchFailed: (): void => {
      const fallbackUrl = fallbackUrlRef.current;
      if (fallbackUrl !== null) onFallback(fallbackUrl);
    },
    cancelOnInteraction,
    navigate,
  });

  return useCallback(
    (route: SmartLinkRoute): void => {
      if (route.target === 'desktop-app') {
        fallbackUrlRef.current = route.fallbackUrl;
        attempt(route.url);
        return;
      }
      navigate(route.url, 'fallback');
    },
    [attempt, navigate],
  );
}
