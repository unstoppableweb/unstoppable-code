'use client';

import { useCallback, useEffect, useRef } from 'react';

export const DESKTOP_LAUNCH_PROBE_MS = 1800;

export type DesktopLaunchNavigate = (
  url: string,
  kind: 'deep-link' | 'fallback',
) => void;

export function defaultDesktopLaunchNavigate(
  url: string,
  kind: 'deep-link' | 'fallback',
): void {
  if (kind === 'fallback') {
    window.location.assign(url);
    return;
  }
  window.location.href = url;
}

export interface DesktopLaunchProbeOptions {
  readonly onLaunchFailed: () => void;
  readonly cancelOnInteraction: boolean;
  readonly navigate?: DesktopLaunchNavigate;
}

export interface DesktopLaunchProbe {
  readonly attempt: (deepLink: string) => void;
  readonly cancel: () => void;
}

export function useDesktopLaunchProbe({
  onLaunchFailed,
  cancelOnInteraction,
  navigate = defaultDesktopLaunchNavigate,
}: DesktopLaunchProbeOptions): DesktopLaunchProbe {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cleanupListenersRef = useRef<(() => void) | null>(null);
  const onLaunchFailedRef = useRef(onLaunchFailed);
  useEffect((): void => {
    onLaunchFailedRef.current = onLaunchFailed;
  }, [onLaunchFailed]);

  const cancel = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    cleanupListenersRef.current?.();
    cleanupListenersRef.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const attempt = useCallback(
    (deepLink: string): void => {
      cancel();

      const cancelOnHide = (): void => {
        if (document.visibilityState === 'hidden') cancel();
      };
      document.addEventListener('visibilitychange', cancelOnHide);
      window.addEventListener('pagehide', cancel);
      const attachTimer = setTimeout((): void => {
        if (!cancelOnInteraction) return;
        document.addEventListener('pointerdown', cancel);
        document.addEventListener('keydown', cancel);
      }, 0);
      cleanupListenersRef.current = (): void => {
        clearTimeout(attachTimer);
        document.removeEventListener('visibilitychange', cancelOnHide);
        window.removeEventListener('pagehide', cancel);
        document.removeEventListener('pointerdown', cancel);
        document.removeEventListener('keydown', cancel);
      };

      timerRef.current = setTimeout((): void => {
        timerRef.current = null;
        cleanupListenersRef.current?.();
        cleanupListenersRef.current = null;
        onLaunchFailedRef.current();
      }, DESKTOP_LAUNCH_PROBE_MS);

      navigate(deepLink, 'deep-link');
    },
    [cancel, cancelOnInteraction, navigate],
  );

  return { attempt, cancel };
}
