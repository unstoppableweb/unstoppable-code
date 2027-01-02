import type { FocusEventHandler, JSX, MouseEventHandler, Ref } from 'react';

export type ScheduleLaneMarkTone =
  | 'success'
  | 'failure'
  | 'running'
  | 'missed'
  | 'neutral'
  | 'no-record'
  | 'upcoming'
  | 'paused';

const TONE_CLASS: Readonly<Record<ScheduleLaneMarkTone, string>> = {
  success: 'bg-current fg-success opacity-50',
  failure: 'bg-current fg-destructive',
  running: 'bg-current fg-info',
  missed: 'bg-current fg-warning',
  neutral: 'bg-current fg-tertiary',
  'no-record': 'bg-current fg-quaternary opacity-50',
  upcoming: 'border border-current fg-tertiary',
  paused: 'border border-dashed border-current fg-tertiary opacity-50',
};

export interface ScheduleLaneMarkProps {
  readonly tone: ScheduleLaneMarkTone;
  readonly density: 'day' | 'week';
  readonly band?: boolean;
  readonly onClick?: () => void;
  readonly attributes?: Readonly<
    Record<`data-${string}`, string | number | boolean | undefined>
  >;
  readonly ref?: Ref<HTMLSpanElement>;
  readonly 'aria-controls'?: string;
  readonly 'aria-describedby'?: string;
  readonly 'aria-expanded'?: boolean;
  readonly onBlur?: FocusEventHandler<HTMLElement>;
  readonly onFocus?: FocusEventHandler<HTMLElement>;
  readonly onMouseEnter?: MouseEventHandler<HTMLElement>;
  readonly onMouseLeave?: MouseEventHandler<HTMLElement>;
}

export function ScheduleLaneMark({
  tone,
  density,
  band = false,
  onClick,
  attributes,
  ref,
  ...trigger
}: ScheduleLaneMarkProps): JSX.Element {
  const width = band ? 'w-full' : density === 'day' ? 'w-0.75' : 'w-0.5';
  const height = tone === 'failure' ? 'h-5' : 'h-3.5';
  return (
    <span
      {...attributes}
      {...trigger}
      ref={ref}
      aria-hidden="true"
      onClick={
        onClick === undefined
          ? undefined
          : (event): void => {
              event.stopPropagation();
              onClick();
            }
      }
      className={`block shrink-0 rounded-xs ${width} ${height} ${TONE_CLASS[tone]} ${onClick === undefined ? '' : 'cursor-pointer'}`}
    />
  );
}

export function ScheduleLaneLegendSwatch({
  tone,
}: {
  readonly tone: ScheduleLaneMarkTone | 'now';
}): JSX.Element {
  if (tone === 'now') {
    return (
      <span
        aria-hidden="true"
        className="block h-3.5 w-0.5 shrink-0 bg-destructive"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`block h-3.5 w-1 shrink-0 rounded-xs ${TONE_CLASS[tone]}`}
    />
  );
}
