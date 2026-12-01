'use client';
import { useEffect, useRef, type RefObject } from 'react';
/** Decorative loops run only while visible, active and permitted by motion settings. */
export function useMarketingDecorationVisibility<
  T extends HTMLElement | SVGElement,
>(scope: 'self' | 'app-window' = 'self'): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    const element =
      scope === 'app-window'
        ? ref.current?.closest<HTMLElement>(
            '[data-testid="home-hero-app-window"]',
          )
        : ref.current;
    if (!element) return;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let intersecting = false;
    const update = (): void => {
      element.style.setProperty(
        '--marketing-decoration-play-state',
        intersecting && !document.hidden && !motion?.matches
          ? 'running'
          : 'paused',
      );
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? undefined
        : new IntersectionObserver((entries) => {
            intersecting = entries.some(
              (entry) => entry.isIntersecting && entry.intersectionRatio > 0,
            );
            update();
          });
    observer?.observe(element);
    motion?.addEventListener('change', update);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      observer?.disconnect();
      motion?.removeEventListener('change', update);
      document.removeEventListener('visibilitychange', update);
      element.style.removeProperty('--marketing-decoration-play-state');
    };
  }, [scope]);
  return ref;
}
