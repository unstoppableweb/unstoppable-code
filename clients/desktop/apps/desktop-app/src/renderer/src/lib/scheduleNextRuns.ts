import {
  CRON_LOOKAHEAD_MINUTES,
  CRON_NO_FUTURE_RUNS,
  formatCronValidationError,
  getNextCronRun,
  parseFiveFieldCron,
} from '@canopy/desktop-shared/lib/automations';

/**
 * Why a cron can't be read, without looking for its runs: cheap enough for
 * every keystroke. `scheduleCronPreview` adds the look for a future run.
 */
export function scheduleCronSyntaxProblem(expression: string): string | null {
  const parsed = parseFiveFieldCron(expression.trim());
  return 'error' in parsed ? formatCronValidationError(parsed.error) : null;
}

/** A cron's coming runs, and why it can't be saved though it reads. */
export interface ScheduleCronPreview {
  readonly runs: readonly number[];
  readonly problem: string | null;
}

/** Minutes checked before the scan gives the renderer back (30 days). */
const STEP_MINUTES = 30 * 24 * 60;

const MINUTE_MS = 60_000;

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * The next `count` runs of a cron after `from` (now, when the preview is
 * worked out), from the scheduler's own calculation (`getNextCronRun`:
 * whole minutes on the clock's instants, matched in local time). No second
 * cron engine.
 *
 * One scan serves both the list and the check the save makes
 * (`validateAutomationTrigger`): no run within its five-year lookahead is
 * its refusal. The scan is bounded by that window from `from`, and it checks
 * at most 30 days at a time, giving the renderer back between steps, so a
 * sparse cron (February 29, or one that never runs) never blocks typing.
 * Each lookup asks for the run strictly after the one before it, so
 * back-to-back minutes are all listed, and a local time a fall-back change
 * repeats is listed on each pass, as the scheduler fires it. Null for a
 * cron that can't be read, or when `signal` aborts.
 */
export async function scheduleCronPreview(
  expression: string,
  from: Date,
  signal?: AbortSignal,
  count = 3,
): Promise<ScheduleCronPreview | null> {
  if (scheduleCronSyntaxProblem(expression) !== null) return null;
  const cron = expression.trim();
  const end = from.getTime() + CRON_LOOKAHEAD_MINUTES * MINUTE_MS;
  const runs: number[] = [];
  let after = from.getTime();
  while (runs.length < count && after < end) {
    const within = Math.min(STEP_MINUTES, Math.ceil((end - after) / MINUTE_MS));
    const next = getNextCronRun(cron, new Date(after), within);
    if (next !== null && next.getTime() > after && next.getTime() <= end) {
      runs.push(next.getTime());
      after = next.getTime();
      continue;
    }
    // None in this step: the next one starts where it stopped.
    after = (Math.floor(after / MINUTE_MS) + 1 + within) * MINUTE_MS;
    await nextTask();
    if (signal?.aborted === true) return null;
  }
  return {
    runs,
    problem:
      runs.length === 0 ? formatCronValidationError(CRON_NO_FUTURE_RUNS) : null,
  };
}

/**
 * Why the scheduler would refuse a cron: it can't be read, or it has no run
 * in the save's lookahead. Null when a save would take it.
 */
export async function scheduleCronSaveProblem(
  expression: string,
): Promise<string | null> {
  const syntax = scheduleCronSyntaxProblem(expression);
  if (syntax !== null) return syntax;
  const preview = await scheduleCronPreview(
    expression,
    new Date(),
    undefined,
    1,
  );
  return preview?.problem ?? null;
}
