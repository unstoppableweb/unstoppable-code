import type { JSX } from 'react';

export type RunOutcome = 'success' | 'failure' | 'neutral';

export const RUN_OUTCOME_STRIP_MAX = 24;

const BAR_INK: Readonly<Record<RunOutcome, string>> = {
  success: 'fg-success opacity-50',
  failure: 'fg-destructive',
  neutral: 'fg-quaternary',
};

export interface RunOutcomeStripProps {
  readonly outcomes: readonly RunOutcome[];
  readonly label: string;
}

export function RunOutcomeStrip({
  outcomes,
  label,
}: RunOutcomeStripProps): JSX.Element {
  const shown = outcomes.slice(-RUN_OUTCOME_STRIP_MAX);
  return (
    <span
      role="img"
      aria-label={label}
      className="inline-flex shrink-0 items-center gap-0.5"
      data-testid="run-outcome-strip"
    >
      {shown.map((outcome, index) => (
        <span
          key={`${outcome}-${String(index)}`}
          className={`h-3.5 w-1.25 shrink-0 rounded-xs bg-current ${BAR_INK[outcome]}`}
          data-outcome={outcome}
        />
      ))}
    </span>
  );
}
