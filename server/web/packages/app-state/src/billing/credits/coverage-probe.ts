export const CREDITS_REPROBE_MIN_INTERVAL_MS = 60_000;
export const CREDITS_REPROBE_MAX_SCOPES = 256;

export interface CreditsCoverageProbe<TAvailability> {
  probe(
    force: boolean,
    key: string,
    readFresh: () => Promise<TAvailability | null>,
  ): Promise<TAvailability | null>;
}

export interface CreditsCoverageProbeOptions {
  readonly now?: () => number;
}

export function createCreditsCoverageProbe<TAvailability>(
  options: CreditsCoverageProbeOptions = {},
): CreditsCoverageProbe<TAvailability> {
  const now = options.now ?? Date.now;
  const lastReprobeAtByScope = new Map<string, number>();
  const reprobeInFlightByScope = new Map<
    string,
    Promise<TAvailability | null>
  >();
  return {
    probe(
      force: boolean,
      key: string,
      readFresh: () => Promise<TAvailability | null>,
    ): Promise<TAvailability | null> {
      const existing = reprobeInFlightByScope.get(key);
      if (existing) return existing;
      const at = now();
      const lastReprobeAt = lastReprobeAtByScope.get(key) ?? 0;
      if (!force && at - lastReprobeAt < CREDITS_REPROBE_MIN_INTERVAL_MS) {
        return Promise.resolve(null);
      }
      lastReprobeAtByScope.delete(key);
      lastReprobeAtByScope.set(key, at);
      if (lastReprobeAtByScope.size > CREDITS_REPROBE_MAX_SCOPES) {
        const oldest = lastReprobeAtByScope.keys().next().value;
        if (oldest !== undefined) lastReprobeAtByScope.delete(oldest);
      }
      const probe = readFresh().finally((): void => {
        if (reprobeInFlightByScope.get(key) === probe) {
          reprobeInFlightByScope.delete(key);
        }
      });
      reprobeInFlightByScope.set(key, probe);
      return probe;
    },
  };
}
