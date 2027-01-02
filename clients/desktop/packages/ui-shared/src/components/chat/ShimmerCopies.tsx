import type { JSX, ReactNode } from 'react';

export function ShimmerCopies({
  children,
  departing,
}: {
  readonly children: ReactNode;
  readonly departing?: ReactNode;
}): JSX.Element {
  return (
    <span
      className="canopy-shimmer-layers"
      data-step-reveal={departing ? '' : undefined}
      aria-hidden="true"
      inert
      data-search-skip=""
    >
      {departing && <span className="canopy-step-departing">{departing}</span>}
      <span className="canopy-shimmer-window" data-shimmer-layer="ink">
        <span className="canopy-shimmer-copy">{children}</span>
      </span>
      <span className="canopy-shimmer-window" data-shimmer-layer="band">
        <span className="canopy-shimmer-copy">{children}</span>
      </span>
    </span>
  );
}
