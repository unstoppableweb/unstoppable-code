import type { JSX, ReactNode } from 'react';

export function CostSourceSwatch({
  color,
}: {
  readonly color: string;
}): JSX.Element {
  return (
    <span
      aria-hidden="true"
      className="size-2 shrink-0 rounded-xs"
      style={{ backgroundColor: color }}
    />
  );
}

export function ContextUsagePlotSurface({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className="relative h-16 w-full rounded-sm bg-muted">{children}</div>
  );
}
