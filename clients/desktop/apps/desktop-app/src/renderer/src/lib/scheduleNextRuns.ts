import {
  CRON_LOOKAHEAD_MINUTES,
  CRON_NO_FUTURE_RUNS,
  formatCronValidationError,
  getNextCronRun,
  parseFiveFieldCron,
} from '@canopy/desktop-shared/lib/automations';

export function scheduleCronSyntaxProblem(expression: string): string | null {
  const parsed = parseFiveFieldCron(expression.trim());
  return 'error' in parsed ? formatCronValidationError(parsed.error) : null;
}

export interface ScheduleCronPreview {
  readonly runs: readonly number[];
  readonly problem: string | null;
}

const STEP_MINUTES = 30 * 24 * 60;

const MINUTE_MS = 60_000;

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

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
