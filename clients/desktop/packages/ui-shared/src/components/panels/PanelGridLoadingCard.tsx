'use client';

import { useLayoutEffect, useState, type JSX } from 'react';
import { LOADING_PLACEHOLDER_DELAY_MS } from '../../lib/useDelayedFlag';
import { CenteredLoadingSpinner } from '../../primitives/CenteredLoadingSpinner';
import { DelayedLoadingPlaceholder } from '../DelayedLoadingPlaceholder';
import { LoadingSpinner } from '../../primitives/LoadingSpinner';

const HANDOFF_WINDOW_MS = 100;

let cardsMounted = 0;
let waitStartedAt = 0;
let lastCardLeftAt = Number.NEGATIVE_INFINITY;

function continuesWait(now: number): boolean {
  return cardsMounted > 0 || now - lastCardLeftAt < HANDOFF_WINDOW_MS;
}

export interface PanelGridLoadingCardProps {
  label?: string;
  testId?: string;
}

export function PanelGridLoadingCard({
  label,
  testId = 'panel-grid-loading',
}: PanelGridLoadingCardProps): JSX.Element {
  const [delayMs] = useState(() => {
    const now = performance.now();
    return continuesWait(now)
      ? Math.max(0, LOADING_PLACEHOLDER_DELAY_MS - (now - waitStartedAt))
      : LOADING_PLACEHOLDER_DELAY_MS;
  });
  useLayoutEffect(() => {
    const now = performance.now();
    if (!continuesWait(now)) waitStartedAt = now;
    cardsMounted += 1;
    return (): void => {
      cardsMounted -= 1;
      lastCardLeftAt = performance.now();
    };
  }, []);

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1"
      data-panel-grid-loading
      data-testid={testId}
    >
      <DelayedLoadingPlaceholder className="flex-1" delayMs={delayMs}>
        {label === undefined ? (
          <CenteredLoadingSpinner />
        ) : (
          <div
            role="status"
            className="flex min-h-full flex-1 flex-col items-center justify-center gap-3 fg-secondary"
          >
            <LoadingSpinner tone="secondary" decorative />
            <span className="text-s">{label}</span>
          </div>
        )}
      </DelayedLoadingPlaceholder>
    </div>
  );
}
