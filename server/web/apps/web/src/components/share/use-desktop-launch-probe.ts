'use client';

import { useCallback, useEffect, useRef } from 'react';

/** How long the page must stay visible before we assume the launch failed. */
export const DESKTOP_LAUNCH_PROBE_MS = 1800;

/**
 * Navigation seam for tests (jsdom cannot stub `window.location`).
 * `deep-link` defaults to a `location.href` assignment, which hands the URL to
 * the OS protocol handler.
 */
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
  /**
   * Runs when the launch heuristic concludes the app never opened. What that
   * means is the caller's decision: the generic share CTAs navigate to
   * `/download`, while a lander with a working in-browser path runs that
   * instead.
   */
  readonly onLaunchFailed: () => void;
  /**
   * Whether re-engaging with the page cancels the pending fallback.
   *
   * `true` for a `/download` fallback: yanking a reading visitor to a download
   * page is hostile, so any interaction calls it off. `false` when the fallback
   * IS what the visitor asked for — cancelling their install because they
   * moved the mouse would strand them on a button that appears to do nothing.
   * Page-visibility cancellation is unconditional either way, since losing
   * visibility is the actual evidence that the OS handed the link to the app.
   */
  readonly cancelOnInteraction: boolean;
  readonly navigate?: DesktopLaunchNavigate;
}

export interface DesktopLaunchProbe {
  /** Hand `deepLink` to the OS and arm the failure timer. */
  readonly attempt: (deepLink: string) => void;
  /** Disarm without running the fallback. */
  readonly cancel: () => void;
}

/**
 * Attempts a desktop deep link and reports whether it evidently failed.
 *
 * There is no API that answers "is the desktop app installed", so this watches
 * for the side effects of a successful hand-off: the page hiding, or the user
 * leaving it. If neither happens before the timer expires, the app almost
 * certainly is not installed and `onLaunchFailed` runs.
 */
export function useDesktopLaunchProbe({
  onLaunchFailed,
  cancelOnInteraction,
  navigate = defaultDesktopLaunchNavigate,
}: DesktopLaunchProbeOptions): DesktopLaunchProbe {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cleanupListenersRef = useRef<(() => void) | null>(null);
  // Read through a ref so a caller re-creating the handler each render does not
  // have to memoize it to keep `attempt` stable. Synced in an effect rather
  // than during render (refs are not writable there), which is safe here: the
  // handler is only ever read after the probe timer elapses, long after commit.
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

      // Cancel the pending fallback when the launch evidently succeeded (page
      // hidden or left) or, when the caller opts in, when the user re-engaged
      // with the page.
      const cancelOnHide = (): void => {
        if (document.visibilityState === 'hidden') cancel();
      };
      document.addEventListener('visibilitychange', cancelOnHide);
      window.addEventListener('pagehide', cancel);
      // Interaction listeners attach on the NEXT task: the activating click's
      // own pointerdown/keydown still propagates to document after this handler
      // returns and must not cancel the fallback it just armed.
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
