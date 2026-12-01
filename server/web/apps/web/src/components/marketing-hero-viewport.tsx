'use client';

import { useSyncExternalStore, type JSX, type ReactNode } from 'react';
import styles from './unstoppable-home-sections.module.css';
import { PHONE_HERO_SELECTION } from '@/lib/marketing-phone-hero';
const QUERY = `(min-width: ${PHONE_HERO_SELECTION.desktopMinWidth}px)`;
type HeroViewportState = 'server' | 'phone' | 'desktop';
function subscribe(onChange: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => {};
  const media = window.matchMedia(QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}
function viewportSnapshot(): HeroViewportState {
  return window.matchMedia?.(QUERY).matches ? 'desktop' : 'phone';
}
function serverSnapshot(): HeroViewportState {
  return 'server';
}
/** Phones never mount the desktop chat's state/effects, including first hydration. */
export function HeroViewport({
  children,
  raster,
  className,
}: {
  children: ReactNode;
  raster: ReactNode;
  className: string;
}): JSX.Element {
  const viewport = useSyncExternalStore(
    subscribe,
    viewportSnapshot,
    serverSnapshot,
  );
  return (
    <div className={className} data-testid="home-hero-panel">
      {viewport !== 'desktop' && raster}
      {viewport !== 'phone' && (
        <div className={styles.heroDesktopFallback}>{children}</div>
      )}
    </div>
  );
}
