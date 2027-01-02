import type { HTMLAttributes, JSX } from 'react';

export type ResizeRailLine = 'vertical' | 'horizontal';

export interface ResizeRailIndicatorProps {
  readonly active: boolean;
  readonly line?: ResizeRailLine;
}

const LINE_SHAPE_CLASS_NAMES: Record<ResizeRailLine, string> = {
  vertical: 'h-[calc(100%-1rem)] w-0.5 self-center',
  horizontal: 'h-0.5 w-[calc(100%-1rem)] self-center',
};

export function ResizeRailIndicator({
  active,
  line = 'vertical',
}: ResizeRailIndicatorProps): JSX.Element {
  return (
    <div
      aria-hidden="true"
      data-resize-rail-indicator={line}
      data-active={active ? 'true' : undefined}
      className={`${LINE_SHAPE_CLASS_NAMES[line]} rounded-full transition-[scale,background-color] ${
        active ? 'bg-accent/80' : 'bg-line-base/70 group-hover:bg-accent/60'
      }`}
    />
  );
}

export function ResizeRailHandle({
  axis,
  edge,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  readonly axis: 'horizontal' | 'vertical';
  readonly edge?: boolean;
}): JSX.Element {
  const shape =
    axis === 'horizontal'
      ? 'h-full w-2 cursor-col-resize items-stretch justify-center'
      : 'h-2 w-full cursor-row-resize flex-col items-center justify-stretch';
  const boundary = edge && (axis === 'horizontal' ? 'border-l' : 'border-t');
  return (
    <div
      {...props}
      className={['group flex shrink-0', shape, boundary, className]
        .filter(Boolean)
        .join(' ')}
    />
  );
}
