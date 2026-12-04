import type { TurnOutcomeCounts } from '@canopy/protocol/remote-control/shell';

/**
 * One outcome count in words: "2 blocked", "1 error", "3 errors",
 * "1 interrupted". Callers pass nonzero counts only.
 *
 * Errors say how many a later call of the same kind recovered:
 * "3 errors, all recovered", "3 errors, 1 recovered", "1 error, recovered".
 * With none recovered, or no count known, the plain count stays.
 */
export function formatTurnOutcomeLabel(
  key: keyof TurnOutcomeCounts,
  count: number,
  recoveredFailed = 0,
): string {
  if (key === 'blocked') return `${count} blocked`;
  if (key === 'interrupted') return `${count} interrupted`;
  const errors = `${count} ${count === 1 ? 'error' : 'errors'}`;
  if (recoveredFailed <= 0) return errors;
  if (recoveredFailed < count) return `${errors}, ${recoveredFailed} recovered`;
  return count === 1 ? `${errors}, recovered` : `${errors}, all recovered`;
}

/** The order every outcome surface reads in: blocked, errors, interrupted. */
export const TURN_OUTCOME_ORDER: readonly (keyof TurnOutcomeCounts)[] = [
  'blocked',
  'failed',
  'interrupted',
];

/** The nonzero outcomes in reading order. */
export function turnOutcomeEntries(
  outcomes: TurnOutcomeCounts | undefined,
): { key: keyof TurnOutcomeCounts; count: number }[] {
  if (!outcomes) return [];
  return TURN_OUTCOME_ORDER.flatMap((key) =>
    outcomes[key] > 0 ? [{ key, count: outcomes[key] }] : [],
  );
}

/** Tool results alone cannot establish whether the agent recovered. */
export const TURN_OUTCOME_UNKNOWN_IMPACT = 'Effect on the result is unknown';
