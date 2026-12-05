'use client';

import dynamic from 'next/dynamic';
import type { JSX } from 'react';

/**
 * Mounts the landing grid panel under `next dev` only. The import sits in a
 * branch the production build removes, so DialKit never reaches a
 * production bundle.
 */
const LandingGridDevTools =
  process.env.NODE_ENV === 'development'
    ? dynamic(() => import('./landing-grid-dev-tools'), { ssr: false })
    : null;

export function LandingDevToolsLoader(): JSX.Element | null {
  return LandingGridDevTools ? <LandingGridDevTools /> : null;
}
