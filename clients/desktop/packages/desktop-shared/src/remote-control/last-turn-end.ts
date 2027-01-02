import type { PersistedChatTab } from '../types';

export function latestChatTurnEnd(
  tab: Pick<
    PersistedChatTab,
    'lastAcceptedUserMessageId' | 'turnEnds' | 'unacceptedTurnEnds'
  >,
):
  | {
      userMessageId: string;
      outcome: 'completed' | 'failed' | 'cancelled';
      endedAt: number;
    }
  | undefined {
  const {
    lastAcceptedUserMessageId: accepted,
    turnEnds,
    unacceptedTurnEnds,
  } = tab;
  if (!turnEnds) return undefined;
  let latest = accepted;
  if (accepted !== undefined && !turnEnds[accepted]) return undefined;
  if (unacceptedTurnEnds) {
    for (const id of Object.keys(unacceptedTurnEnds)) {
      const end = turnEnds[id];
      if (
        end &&
        (latest === undefined || end.endedAt >= turnEnds[latest].endedAt)
      )
        latest = id;
    }
  }
  if (latest === undefined) return undefined;
  const { outcome, endedAt } = turnEnds[latest];
  return { userMessageId: latest, outcome, endedAt };
}
