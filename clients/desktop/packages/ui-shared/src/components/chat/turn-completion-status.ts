import type { TurnOutcomeCounts } from '@canopy/protocol/remote-control/shell';

export type TurnCompletionStatus =
  | 'complete'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type TurnTerminalStatus = Exclude<TurnCompletionStatus, 'complete'>;

export interface TurnCompletionEvidence {
  readonly settled: boolean;
  readonly recorded?: TurnTerminalStatus;
  readonly outcomes?: TurnOutcomeCounts;
}

export function resolveTurnCompletionStatus({
  settled,
  recorded,
  outcomes,
}: TurnCompletionEvidence): TurnCompletionStatus | undefined {
  if (!settled) return undefined;
  if (recorded === 'failed' || recorded === 'cancelled') return recorded;
  if (recorded === 'interrupted') return 'interrupted';
  if ((outcomes?.interrupted ?? 0) > 0) return 'interrupted';
  return 'complete';
}
