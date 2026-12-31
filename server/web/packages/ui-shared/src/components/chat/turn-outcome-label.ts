import type { TurnOutcomeCounts } from '@canopy/protocol/remote-control/shell';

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

export const TURN_OUTCOME_ORDER: readonly (keyof TurnOutcomeCounts)[] = [
  'blocked',
  'failed',
  'interrupted',
];

export function turnOutcomeEntries(
  outcomes: TurnOutcomeCounts | undefined,
): { key: keyof TurnOutcomeCounts; count: number }[] {
  if (!outcomes) return [];
  return TURN_OUTCOME_ORDER.flatMap((key) =>
    outcomes[key] > 0 ? [{ key, count: outcomes[key] }] : [],
  );
}

export const TURN_OUTCOME_UNKNOWN_IMPACT = 'Effect on the result is unknown';
