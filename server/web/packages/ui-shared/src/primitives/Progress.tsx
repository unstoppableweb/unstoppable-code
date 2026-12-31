import type { JSX, Ref } from 'react';
import { STATUS_GLYPHS, type StatusGlyphState } from '../lib/status-glyph';
import { CometSpinner } from './CometSpinner';
import { ContinuousMotionSpan } from '../lib/ContinuousMotionSpan';
import { StatusGlyph } from './StatusGlyph';

export type ProgressTone = 'accent' | 'warning' | 'destructive' | 'neutral';

export type ProgressBarSize = 'default' | 'compact';

const BAR_FILL: Readonly<Record<ProgressTone, string>> = {
  accent: 'bg-accent',
  warning: 'bg-warning',
  destructive: 'bg-destructive',
  neutral: 'bg-fg-tertiary',
};

const BAR_HEIGHT: Readonly<Record<ProgressBarSize, string>> = {
  default: 'h-1.5',
  compact: 'h-1',
};

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 100);
}

export interface ProgressBarProps {
  readonly presentation?: 'bar' | 'row';
  readonly value: number;
  readonly label: string;
  readonly hideLabel?: boolean;
  readonly valueText?: string;
  readonly indeterminate?: boolean;
  readonly tone?: ProgressTone;
  readonly size?: ProgressBarSize;
  readonly className?: string;
  readonly dataTestId?: string;
}

export function ProgressBar({
  presentation = 'bar',
  value,
  label,
  hideLabel = false,
  valueText,
  indeterminate = false,
  tone = 'accent',
  size = 'default',
  className = '',
  dataTestId,
}: ProgressBarProps): JSX.Element {
  const clamped = clampPercent(value);
  if (presentation === 'row' && hideLabel && !indeterminate) {
    return (
      <span
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clamped)}
        aria-valuetext={valueText}
        data-testid={dataTestId}
        className="pointer-events-none absolute inset-0 -z-10 origin-left bg-linear-to-r from-transparent to-fg-primary opacity-6 motion-safe:transition-transform"
        style={{ transform: `scaleX(${clamped / 100})` }}
      />
    );
  }
  const bar = (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.round(clamped)}
      aria-valuetext={indeterminate ? undefined : valueText}
      data-tone={tone}
      data-testid={hideLabel ? dataTestId : undefined}
      className={`relative w-full overflow-hidden rounded-full bg-muted ${BAR_HEIGHT[size]}${hideLabel && className ? ` ${className}` : ''}`}
    >
      {indeterminate ? (
        <ContinuousMotionSpan className="absolute inset-0">
          <span
            className={`${BAR_FILL[tone]} block h-full w-1/3 rounded-full animate-progress-indeterminate motion-reduce:animate-none`}
          />
        </ContinuousMotionSpan>
      ) : (
        <div
          className={`${BAR_FILL[tone]} h-full w-full rounded-full transition-transform duration-300 ease-out motion-reduce:transition-none`}
          style={{ transform: `translateX(${clamped - 100}%)` }}
        />
      )}
    </div>
  );
  if (hideLabel) return bar;
  return (
    <div
      className={`flex w-full min-w-0 flex-col gap-1${className ? ` ${className}` : ''}`}
      data-testid={dataTestId}
    >
      <div
        className="flex min-w-0 items-baseline justify-between gap-3 text-caption"
        aria-hidden="true"
        data-progress-label-row=""
      >
        <span className="min-w-0 truncate fg-secondary">{label}</span>
        {indeterminate ? null : (
          <span className="shrink-0 tabular-nums fg-tertiary">
            {valueText ?? `${Math.round(clamped)}%`}
          </span>
        )}
      </div>
      {bar}
    </div>
  );
}

export interface BarSegment {
  readonly key: string;
  readonly value: number;
  readonly color: string;
}

export type SegmentsBarSize = ProgressBarSize | 'large';

const SEGMENTS_HEIGHT: Readonly<Record<SegmentsBarSize, string>> = {
  ...BAR_HEIGHT,
  large: 'h-2',
};

export interface SegmentsBarProps {
  readonly segments: readonly BarSegment[];
  readonly scale?: number;
  readonly label?: string;
  readonly size?: SegmentsBarSize;
  readonly fillRef?: Ref<HTMLDivElement>;
  readonly dataTestId?: string;
}

export function SegmentsBar({
  segments,
  scale = 1,
  label,
  size = 'default',
  fillRef,
  dataTestId,
}: SegmentsBarProps): JSX.Element {
  const parts = segments.filter(
    (segment) => Number.isFinite(segment.value) && segment.value > 0,
  );
  const largest = parts.reduce(
    (max, segment) => Math.max(max, segment.value),
    0,
  );
  const total = parts.reduce(
    (sum, segment) => sum + segment.value / largest,
    0,
  );
  return (
    <div
      role={label === undefined ? undefined : 'img'}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      data-testid={dataTestId}
      className={`flex w-full overflow-hidden rounded-full bg-muted ${SEGMENTS_HEIGHT[size]}`}
    >
      <div
        ref={fillRef}
        aria-hidden="true"
        className="flex h-full origin-top-left gap-px overflow-hidden rounded-full"
        style={{ width: `${total > 0 ? clampPercent(scale * 100) : 0}%` }}
      >
        {parts.map((segment) => (
          <span
            key={segment.key}
            className="h-full"
            style={{
              flexGrow: segment.value / largest / total,
              flexBasis: 0,
              backgroundColor: segment.color,
            }}
          />
        ))}
      </div>
    </div>
  );
}

const RING_SIZE = { default: 16, large: 24 };
const RING_STROKE = 2;

const RING_STROKES: Readonly<
  Record<ProgressTone, { readonly arc: string; readonly track: string }>
> = {
  neutral: { arc: 'var(--fg-secondary)', track: 'var(--bg-muted)' },
  accent: { arc: 'var(--fg-accent)', track: 'var(--bg-accent-subtle)' },
  warning: { arc: 'var(--fg-warning)', track: 'var(--bg-warning-subtle)' },
  destructive: {
    arc: 'var(--fg-destructive)',
    track: 'var(--bg-destructive-subtle)',
  },
};

export interface ProgressRingProps {
  readonly size?: keyof typeof RING_SIZE;
  readonly value: number;
  readonly tone: ProgressTone;
  readonly label?: string;
  readonly valueText?: string;
  readonly className?: string;
}

export function ProgressRing({
  size = 'default',
  value,
  tone,
  label,
  valueText,
  className,
}: ProgressRingProps): JSX.Element {
  const clamped = clampPercent(value);
  const diameter = RING_SIZE[size];
  const center = diameter / 2;
  const radius = (diameter - RING_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  const strokes = RING_STROKES[tone];
  const named = label !== undefined;
  return (
    <svg
      width={diameter}
      height={diameter}
      viewBox={`0 0 ${diameter} ${diameter}`}
      className={className}
      data-tone={tone}
      role={named ? 'progressbar' : undefined}
      aria-label={label}
      aria-valuemin={named ? 0 : undefined}
      aria-valuemax={named ? 100 : undefined}
      aria-valuenow={named ? Math.round(clamped) : undefined}
      aria-valuetext={named ? valueText : undefined}
      aria-hidden={named ? undefined : true}
    >
      <circle
        data-part="track"
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={strokes.track}
        strokeWidth={RING_STROKE}
      />
      <circle
        data-part="arc"
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={strokes.arc}
        strokeWidth={RING_STROKE}
        strokeDasharray={circumference}
        strokeDashoffset={circumference - (clamped / 100) * circumference}
        strokeLinecap="round"
        transform={`rotate(-90 ${center} ${center})`}
        className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
      />
    </svg>
  );
}

export interface ProgressStep {
  readonly id: string;
  readonly state: StatusGlyphState;
}

export interface ProgressStepsProps {
  readonly appearance?: 'glyphs' | 'dots';
  readonly stages: readonly (readonly ProgressStep[])[];
  readonly label?: string;
  readonly className?: string;
  readonly dataTestId?: string;
}

function StepDot({ state }: { readonly state: StatusGlyphState }): JSX.Element {
  const ink =
    state === 'queued' || state === 'cancelled'
      ? 'fg-tertiary/40'
      : STATUS_GLYPHS[state].ink || 'fg-tertiary';
  return (
    <svg
      width={4}
      height={4}
      viewBox="0 0 4 4"
      aria-hidden="true"
      className={ink}
    >
      <circle cx={2} cy={2} r={2} fill="currentColor" />
    </svg>
  );
}

function RunningStepDot(): JSX.Element {
  return (
    <span className="relative inline-flex size-3 shrink-0 items-center justify-center">
      <span className="absolute inset-0 rounded-full border-2 border-current fg-primary/25" />
      <span className="absolute inset-0 flex items-center justify-center">
        <CometSpinner sizePx={12} tone="primary" />
      </span>
      <svg
        width={4}
        height={4}
        viewBox="0 0 4 4"
        aria-hidden="true"
        className="fg-primary"
      >
        <circle cx={2} cy={2} r={2} fill="currentColor" />
      </svg>
    </span>
  );
}

export function ProgressStepMark({
  state,
}: {
  readonly state: StatusGlyphState;
}): JSX.Element {
  return state === 'running' ? <RunningStepDot /> : <StepDot state={state} />;
}

export function ProgressStageRule(): JSX.Element {
  return (
    <span
      className="h-px w-1.5 bg-line-base"
      data-progress-stage-separator=""
    />
  );
}

function isFinished(state: StatusGlyphState): boolean {
  return state === 'done' || state === 'merged';
}

export function ProgressSteps({
  stages,
  appearance = 'glyphs',
  label,
  className,
  dataTestId,
}: ProgressStepsProps): JSX.Element | null {
  const steps = stages.flat();
  if (steps.length === 0) return null;
  const finished = steps.filter((step) => isFinished(step.state)).length;
  const dots = appearance === 'dots';
  const named = label !== undefined;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1${className ? ` ${className}` : ''}`}
      data-testid={dataTestId}
      data-progress-appearance={appearance}
      role={named ? 'progressbar' : undefined}
      aria-label={label}
      aria-valuemin={named ? 0 : undefined}
      aria-valuemax={named ? steps.length : undefined}
      aria-valuenow={named ? finished : undefined}
      aria-valuetext={named ? `${finished} of ${steps.length} done` : undefined}
      aria-hidden={named ? undefined : true}
    >
      {stages.map((stage, stageIndex) =>
        stage.length === 0 ? null : (
          <span
            key={stage[0].id}
            className={`inline-flex items-center ${dots ? 'gap-1.5' : 'gap-1'}`}
          >
            {stageIndex > 0 && <ProgressStageRule />}
            <span
              className={`inline-flex items-center ${dots ? 'gap-1.5' : 'gap-0.75'}`}
            >
              {stage.map((step) => (
                <span
                  key={step.id}
                  className="inline-flex"
                  data-progress-step={step.id}
                  data-status-glyph-state={step.state}
                >
                  {dots ? (
                    <ProgressStepMark state={step.state} />
                  ) : (
                    <StatusGlyph state={step.state} size={12} />
                  )}
                </span>
              ))}
            </span>
          </span>
        ),
      )}
    </span>
  );
}
