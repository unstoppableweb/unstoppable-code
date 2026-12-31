'use client';

import dynamic from 'next/dynamic';
import type { JSX } from 'react';

const LandingGridDevTools =
  process.env.NODE_ENV === 'development'
    ? dynamic(() => import('./landing-grid-dev-tools'), { ssr: false })
    : null;

export function LandingDevToolsLoader(): JSX.Element | null {
  return LandingGridDevTools ? <LandingGridDevTools /> : null;
}
