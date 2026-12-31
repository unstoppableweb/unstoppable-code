import type { JSX } from 'react';

/** How one run ended, as the strip draws it. */
export type RunOutcome = 'success' | 'failure' | 'neutral';

/** The most runs a strip draws: the newest ones. */
export const RUN_OUTCOME_STRIP_MAX = 24;

const BAR_INK: Readonly<Record<RunOutcome, string>> = {
  // A success is the common case, so it sits back at half strength and a
  // failure stands out at full strength.
  success: 'fg-success opacity-50',
  failure: 'fg-destructive',
  neutral: 'fg-quaternary',
};

export interface RunOutcomeStripProps {
  /** How each run ended, oldest first; the newest 24 are drawn. */
  readonly outcomes: readonly RunOutcome[];
  /** The spoken summary, such as `8 runs, 1 failed`. */
  readonly label: string;
}

/**
 * One bar per run, oldest on the left and newest on the right: a quiet
 * preview of how a workflow's repeated runs went. Pure display; the caller
 * writes the summary the bars stand for.
 */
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
          // Runs repeat outcomes, so position is the only stable identity.
          key={`${outcome}-${String(index)}`}
          className={`h-3.5 w-1.25 shrink-0 rounded-xs bg-current ${BAR_INK[outcome]}`}
          data-outcome={outcome}
        />
      ))}
    </span>
  );
}
