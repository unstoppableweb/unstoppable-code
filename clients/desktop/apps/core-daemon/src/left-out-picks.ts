import type {
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { SkippedPick } from '@canopy/protocol/skipped-picks';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import type { TurnUnreadyPicks } from './agent-turn-capabilities';

const items = ({ length }: TurnUnreadyPicks): string =>
  length === 1
    ? "something its chat selects that isn't ready"
    : `${String(length)} things its chat selects that aren't ready`;

const line = ({ name, reason }: TurnUnreadyPicks[number]): string =>
  `- ${reason.includes(name) ? reason : `${name}: ${reason}`}`;

export function unreadyPicksText(
  unready: TurnUnreadyPicks,
  named = true,
): string | undefined {
  if (unready.length === 0) return undefined;
  const ran = `This message ran without ${items(unready)}`;
  return named ? `${ran}:\n${unready.map(line).join('\n')}` : `${ran}.`;
}

export function createLeftOutLog(options: {
  readonly unready: (turnRunId: string) => TurnUnreadyPicks;
  readonly skipped: (turnRunId: string) => readonly SkippedPick[];
  readonly hide: (scope: WorkerAgentTurnScope) => DaemonSecretHiding;
  readonly log: { info(message: string, details: unknown): void };
}): (turn: Pick<WorkerAgentTurnRunParams, 'scope' | 'turnRunId'>) => void {
  return ({ scope, turnRunId }) => {
    const left = [
      ...options.unready(turnRunId),
      ...options.skipped(turnRunId),
    ].map(({ kind, name, reason }) => ({
      kind,
      ...(name !== undefined && { name }),
      reason,
    }));
    if (left.length === 0) return;
    options.log.info('A message ran without items that its chat selects', {
      leftOut:
        options.hide(scope)(left)?.value ?? left.map(({ kind }) => ({ kind })),
    });
  };
}
