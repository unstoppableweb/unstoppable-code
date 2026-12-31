import type { FocusEventHandler, JSX, MouseEventHandler, Ref } from 'react';

/**
 * How a Schedule lane mark looks: a run's outcome, or a predicted fire. A
 * past fire with no run loaded is `no-record`, never a success; a future
 * one is `upcoming` (hollow), and one of a schedule that is off is
 * `paused` (hollow, dashed, faint).
 */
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
  // The common outcome sits back at half strength; a failure stands out at
  // full strength and taller.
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
  /** A Day track draws 3px marks, a Week track 2px. */
  readonly density: 'day' | 'week';
  /** Several fires in one bucket: the mark fills its placed width. */
  readonly band?: boolean;
  /** What a click does; a pointer target only, never a Tab stop. */
  readonly onClick?: () => void;
  /** The calendar's `data-*` hooks. */
  readonly attributes?: Readonly<
    Record<`data-${string}`, string | number | boolean | undefined>
  >;
  readonly ref?: Ref<HTMLSpanElement>;
  // A hover card trigger's handlers, passed through.
  readonly 'aria-controls'?: string;
  readonly 'aria-describedby'?: string;
  readonly 'aria-expanded'?: boolean;
  readonly onBlur?: FocusEventHandler<HTMLElement>;
  readonly onFocus?: FocusEventHandler<HTMLElement>;
  readonly onMouseEnter?: MouseEventHandler<HTMLElement>;
  readonly onMouseLeave?: MouseEventHandler<HTMLElement>;
}

/**
 * One fire, or one bucket of fires, on a Schedule lane's track. The lane
 * places it; its keyboard route is the lane's name button, so a week of
 * marks is never hundreds of Tab stops.
 */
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

/** A legend entry's swatch: a mark's look, or the red now line. */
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
