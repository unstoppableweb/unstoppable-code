'use client';

import { useCallback, useRef } from 'react';
import type { SmartLinkRoute } from '@/lib/smart-links/resolve';
import {
  defaultDesktopLaunchNavigate,
  useDesktopLaunchProbe,
  type DesktopLaunchNavigate,
} from './use-desktop-launch-probe';

export interface SmartLinkLaunchOptions {
  readonly onFallback: (fallbackUrl: string) => void;
  readonly cancelOnInteraction: boolean;
  readonly navigate?: DesktopLaunchNavigate;
}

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
