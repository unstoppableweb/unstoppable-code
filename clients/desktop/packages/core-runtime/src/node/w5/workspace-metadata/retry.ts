import { W5FileWriteRefusedError } from '../commit-log-file-store';

export const W5_DECISION_ONLY_ATTEMPTS = 3;

export type W5DecisionOnlyRetryOutcome = 'retried' | 'exhausted';

export interface W5DecisionOnlyRetry {
  run<T>(label: string, attempt: () => Promise<T>): Promise<T>;
  counts(): ReadonlyMap<string, number>;
}

export function createW5DecisionOnlyRetry(
  attempts: number = W5_DECISION_ONLY_ATTEMPTS,
): W5DecisionOnlyRetry {
  const counts = new Map<string, number>();
  const count = (label: string, outcome: W5DecisionOnlyRetryOutcome): void => {
    const key = `${label} fingerprint ${outcome}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  return {
    async run<T>(label: string, attempt: () => Promise<T>): Promise<T> {
      for (let tried = 1; ; tried += 1) {
        try {
          return await attempt();
        } catch (error) {
          if (!(error instanceof W5FileWriteRefusedError)) throw error;
          if (tried >= attempts) {
            count(label, 'exhausted');
            throw error;
          }
          count(label, 'retried');
        }
      }
    },
    counts: () => new Map(counts),
  };
}
