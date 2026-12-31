import type { TurnOutcomeCounts } from '@canopy/protocol/remote-control/shell';

/**
 * One outcome count in words: "2 blocked", "1 failed", "3 failed",
 * "1 interrupted". Callers pass nonzero counts only.
 *
 * Failures say how many a later call of the same kind recovered:
 * "3 failed, all recovered", "3 failed, 1 recovered", "1 failed, recovered".
 * With none recovered, or no count known, the plain count stays.
 */
export function formatTurnOutcomeLabel(
  key: keyof TurnOutcomeCounts,
  count: number,
  recoveredFailed = 0,
): string {
  if (key === 'blocked') return `${count} blocked`;
  if (key === 'interrupted') return `${count} interrupted`;
  const failed = `${count} failed`;
  if (recoveredFailed <= 0) return failed;
  if (recoveredFailed < count) return `${failed}, ${recoveredFailed} recovered`;
  return count === 1 ? `${failed}, recovered` : `${failed}, all recovered`;
}

/** The order every outcome surface reads in: blocked, failed, interrupted. */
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
