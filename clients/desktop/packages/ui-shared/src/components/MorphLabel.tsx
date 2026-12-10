import type { JSX, ReactNode } from 'react';
import { useTopBarCompact } from './top-bar-compact';

/**
 * The container breakpoint a {@link MorphLabel} switches at. Each pairs a
 * named container with a width, matching a rule in `canopy-tokens-core.css`:
 * `topbar-640` is 640px of `@container/topbar`, `prbar-560` 560px of
 * `@container/prbar`.
 */
export type MorphLabelBreakpoint = 'topbar-640' | 'prbar-560';

export interface MorphLabelProps {
  readonly at: MorphLabelBreakpoint;
  /**
   * When the content shows: `wide` from the breakpoint up (a label), or
   * `narrow` below it (the icon a label replaces).
   */
  readonly show?: 'wide' | 'narrow';
  /**
   * Which side's 6px parent gap folds away with the content. Without it the
   * content sits in a parent with no gap.
   */
  readonly gap?: 'start' | 'end';
  readonly children: ReactNode;
}

/**
 * Whether a `topbar-640` part is open, from the top bar's latched compact
 * state, or `null` where the container query still decides (outside a top
 * bar, or before it has measured itself). Shared with the content-width pad
 * of `ExecutionActionButton`, which follows the same state.
 */
export function useTopBarMorphOpen(
  at: MorphLabelBreakpoint,
  show: 'wide' | 'narrow',
): boolean | null {
  const compact = useTopBarCompact();
  if (at !== 'topbar-640' || compact === null) return null;
  return show === 'wide' ? !compact : compact;
}

/**
 * A label or icon that folds away and back as its container crosses a
 * width, easing its width, fade, scale and blur instead of popping (the
 * motion lives in `canopy-tokens-core.css`). A container query decides,
 * except at `topbar-640` inside a measured top bar: there the bar's latched
 * state does (`data-morph-state`), so jitter around 640px cannot fold and
 * unfold it every frame. It re-renders only when that state flips.
 */
export function MorphLabel({
  at,
  show = 'wide',
  gap,
  children,
}: MorphLabelProps): JSX.Element {
  const open = useTopBarMorphOpen(at, show);
  return (
    <span
      className="canopy-morph"
      // A latched part drops its breakpoint so the container query no
      // longer applies to it; closed is the base state.
      data-morph-at={open === null ? at : undefined}
      data-morph-show={open === null ? show : undefined}
      data-morph-state={open === null ? undefined : open ? 'open' : 'closed'}
      data-morph-gap={gap}
    >
      <span className="canopy-morph-clip">
        <span className="canopy-morph-ink">{children}</span>
      </span>
    </span>
  );
}
