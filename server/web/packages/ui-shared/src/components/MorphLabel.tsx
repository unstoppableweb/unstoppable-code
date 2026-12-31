import type { JSX, ReactNode } from 'react';
import { useTopBarCompact } from './top-bar-compact';

export type MorphLabelBreakpoint = 'topbar-640' | 'prbar-560';

export interface MorphLabelProps {
  readonly at: MorphLabelBreakpoint;
  readonly show?: 'wide' | 'narrow';
  readonly gap?: 'start' | 'end';
  readonly children: ReactNode;
}

export function useTopBarMorphOpen(
  at: MorphLabelBreakpoint,
  show: 'wide' | 'narrow',
): boolean | null {
  const compact = useTopBarCompact();
  if (at !== 'topbar-640' || compact === null) return null;
  return show === 'wide' ? !compact : compact;
}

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
