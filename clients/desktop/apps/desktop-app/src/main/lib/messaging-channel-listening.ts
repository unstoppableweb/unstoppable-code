import {
  messagingChannelListeningPatch,
  parseMessagingChannelListeningRequest,
  type MessagingChannelListeningPreferences,
  type MessagingChannelListeningRequest,
} from '@canopy/protocol/messaging-channels';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { updatePreferencesFile } from './preferences-store';

/**
 * Sets one messaging channel's listening value on this computer (CAN-9039).
 * The per-channel map is merged inside the preferences write queue, from
 * the preferences that queue just read, so a save from another window, a
 * paired computer or Slack's Connect at the same moment is never dropped.
 * Slack's old key is written with it (`messagingChannelListeningPatch`).
 * The write takes the internal route, as Slack's Connect always did: no
 * preference save rule refuses these keys and no commit effect reads them,
 * so nothing `preferences:save` would run on top is skipped.
 */
export function saveMessagingChannelListening({
  channel,
  listening,
}: MessagingChannelListeningRequest): Promise<PreferencesData> {
  return updatePreferencesFile((current) =>
    messagingChannelListeningPatch(current, channel, listening),
  );
}

/**
 * `preferences:set-messaging-channel-listening`: the request is checked
 * before anything is read or written, then saved, announced through
 * `broadcast`, and answered with both listening keys as saved.
 */
export async function setMessagingChannelListening(
  request: unknown,
  broadcast: (saved: PreferencesData) => void,
): Promise<MessagingChannelListeningPreferences> {
  const parsed = parseMessagingChannelListeningRequest(request);
  if (parsed === null)
    throw new Error('Invalid messaging channel listening request.');
  const saved = await saveMessagingChannelListening(parsed);
  broadcast(saved);
  return {
    messagingChannelRequestsEnabled: saved.messagingChannelRequestsEnabled,
    slackOrchestratorRequestsEnabled: saved.slackOrchestratorRequestsEnabled,
  };
}
