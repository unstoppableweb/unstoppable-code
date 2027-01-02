'use client';

import {
  createContext,
  useContext,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  LOADING_PLACEHOLDER_DELAY_MS,
  PlaceholderVisibilityContext,
  SLOW_LOAD_NOTE_DELAY_MS,
  useDelayedFlag,
} from '../lib/useDelayedFlag';
import { SlowLoadNote } from './SlowLoadNote';

export interface DelayedLoadingPlaceholderProps {
  readonly children: ReactNode;
  readonly delayMs?: number;
  readonly slowNote?: ReactNode;
  readonly slowAfterMs?: number;
  readonly className?: string;
}

const LoadingHandoffContext = createContext(false);

export function LoadingHandoff({
  active,
  children,
}: {
  readonly active: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const closed = useDelayedFlag(active, LOADING_PLACEHOLDER_DELAY_MS);
  return (
    <LoadingHandoffContext.Provider value={active && !closed}>
      {children}
    </LoadingHandoffContext.Provider>
  );
}

export function DelayedLoadingPlaceholder({
  children,
  delayMs: delayProp,
  slowNote,
  slowAfterMs = SLOW_LOAD_NOTE_DELAY_MS,
  className = '',
}: DelayedLoadingPlaceholderProps): JSX.Element {
  const handoffOpen = useContext(LoadingHandoffContext);
  const parentVisible = useContext(PlaceholderVisibilityContext);
  const [handoff] = useState(handoffOpen);
  const delayMs = delayProp ?? (handoff ? 0 : LOADING_PLACEHOLDER_DELAY_MS);
  const delayed = useDelayedFlag(delayMs > 0, delayMs);
  const visible = delayMs <= 0 || delayed;
  const slow = useDelayedFlag(slowNote !== undefined, slowAfterMs);
  return (
    <div
      data-testid="delayed-loading-placeholder"
      data-visible={visible ? 'true' : 'false'}
      className={`flex min-h-full flex-1 flex-col ${visible ? '' : 'invisible'} ${className}`}
    >
      <PlaceholderVisibilityContext.Provider value={parentVisible && visible}>
        {children}
      </PlaceholderVisibilityContext.Provider>
      {slowNote === undefined ? null : (
        <div className="pt-3 empty:hidden">
          <SlowLoadNote show={slow}>{slowNote}</SlowLoadNote>
        </div>
      )}
    </div>
  );
}
