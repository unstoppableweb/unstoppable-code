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
  /** The placeholder: a skeleton in the content's shape, or `CenteredLoadingSpinner`. */
  readonly children: ReactNode;
  /**
   * `0` shows it from the first render, for a placeholder that takes over
   * from one already on screen. Omitted, it waits the shared delay, or none
   * inside an open {@link LoadingHandoff}.
   */
  readonly delayMs?: number;
  /**
   * What is still loading, said once the load runs past `slowAfterMs`:
   * "Still loading workflows…". It sits below the placeholder, so the
   * placeholder never moves when it appears. Omitted, no note shows.
   */
  readonly slowNote?: ReactNode;
  /** Wait, from mount, before `slowNote` shows. */
  readonly slowAfterMs?: number;
  /** Size or placement of the reserved box. */
  readonly className?: string;
}

const LoadingHandoffContext = createContext(false);

/**
 * Marks a subtree that replaced a loading placeholder the viewer could see.
 * A {@link DelayedLoadingPlaceholder} that mounts inside it within the
 * shared delay shows at once, so the screen never blanks between the outer
 * skeleton and the subtree's own. Placeholders that mount later (a filter
 * change) wait as usual.
 */
export function LoadingHandoff({
  active,
  children,
}: {
  /** The placeholder this subtree replaced was on screen. */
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

/**
 * Holds a loading placeholder's space from the first render and shows it only
 * once the delay passes, so content that arrives quickly never flashes a
 * skeleton and never shifts the layout. Unmounting it (content arrived)
 * cancels the timers. The placeholder appears in one step, with no fade.
 * Given a `slowNote`, a load that runs long also says what is slow.
 */
export function DelayedLoadingPlaceholder({
  children,
  delayMs: delayProp,
  slowNote,
  slowAfterMs = SLOW_LOAD_NOTE_DELAY_MS,
  className = '',
}: DelayedLoadingPlaceholderProps): JSX.Element {
  const handoffOpen = useContext(LoadingHandoffContext);
  const parentVisible = useContext(PlaceholderVisibilityContext);
  // Latched at mount: the window closing must not hide it again.
  const [handoff] = useState(handoffOpen);
  const delayMs = delayProp ?? (handoff ? 0 : LOADING_PLACEHOLDER_DELAY_MS);
  const delayed = useDelayedFlag(delayMs > 0, delayMs);
  const visible = delayMs <= 0 || delayed;
  // Only a placeholder with a note arms the second clock.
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
