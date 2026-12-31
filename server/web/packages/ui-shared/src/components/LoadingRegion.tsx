'use client';

import type { JSX } from 'react';
import {
  LOADING_PLACEHOLDER_DELAY_MS,
  SLOW_LOAD_NOTE_DELAY_MS,
  useDelayedFlag,
} from '../lib/useDelayedFlag';
import { CenteredLoadingSpinner } from '../primitives/CenteredLoadingSpinner';
import { SlowLoadNote } from './SlowLoadNote';

export interface LoadingRegionProps {
  readonly layout: 'fill' | 'intrinsic';
  readonly slowNote?: string;
  readonly delayMs?: number;
  readonly slowAfterMs?: number;
}

export function LoadingRegion({
  layout,
  slowNote,
  delayMs = LOADING_PLACEHOLDER_DELAY_MS,
  slowAfterMs = SLOW_LOAD_NOTE_DELAY_MS,
}: LoadingRegionProps): JSX.Element {
  const visible = useDelayedFlag(true, delayMs);
  const slow = useDelayedFlag(slowNote !== undefined, slowAfterMs);
  const body =
    layout === 'fill'
      ? 'minmax(0, 1fr)'
      : 'minmax(calc(var(--spacing) * 24 + 14px), 1fr)';
  return (
    <div
      data-testid="delayed-loading-placeholder"
      data-loading-region={layout}
      data-visible={visible ? 'true' : 'false'}
      className={`${layout === 'fill' ? 'grid h-full min-h-0 flex-1' : 'grid'} ${slowNote === undefined ? '' : 'gap-3'} ${visible ? '' : 'invisible'}`}
      style={{
        gridTemplateRows: body + (slowNote === undefined ? '' : ' auto'),
      }}
    >
      <CenteredLoadingSpinner />
      {slowNote === undefined ? null : (
        <div className="relative">
          <span
            aria-hidden="true"
            className="invisible block text-pretty text-xs fg-tertiary"
          >
            {slowNote}
          </span>
          <SlowLoadNote show={slow} className="absolute inset-0">
            {slowNote}
          </SlowLoadNote>
        </div>
      )}
    </div>
  );
}
