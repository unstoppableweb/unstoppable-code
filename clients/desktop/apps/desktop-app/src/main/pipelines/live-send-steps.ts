export interface SendStep {
  readonly executionId: string;
  readonly stepId: string;
}

const live = new Map<string, Set<AbortSignal>>();

const stepKey = ({ executionId, stepId }: SendStep): string =>
  JSON.stringify([executionId, stepId]);

export async function runLiveSendStep<Result>(
  step: SendStep,
  signal: AbortSignal,
  run: () => Promise<Result>,
): Promise<Result> {
  const key = stepKey(step);
  const signals = live.get(key) ?? new Set<AbortSignal>();
  live.set(key, signals.add(signal));
  try {
    return await run();
  } finally {
    signals.delete(signal);
    if (signals.size === 0 && live.get(key) === signals) live.delete(key);
  }
}

export function isSendStepLive(step: SendStep): boolean {
  return [...(live.get(stepKey(step)) ?? [])].some(({ aborted }) => !aborted);
}
