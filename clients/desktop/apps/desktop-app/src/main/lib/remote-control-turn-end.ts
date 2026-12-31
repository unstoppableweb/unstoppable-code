import { latestChatTurnEnd } from '@canopy/desktop-shared/remote-control/last-turn-end';
import type {
  PersistedChatTab,
  RemoteControlChatTurnEnd,
} from '@canopy/desktop-shared/types';

export function projectRemoteControlLastTurnEnd(
  tab: PersistedChatTab,
): RemoteControlChatTurnEnd | undefined {
  const latest = latestChatTurnEnd(tab);
  if (!latest) return undefined;
  return { ...latest, endedAt: new Date(latest.endedAt).toISOString() };
}
