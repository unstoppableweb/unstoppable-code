import {
  messagingChannelListeningPatch,
  parseMessagingChannelListeningRequest,
  type MessagingChannelListeningPreferences,
  type MessagingChannelListeningRequest,
} from '@canopy/protocol/messaging-channels';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { updatePreferencesFile } from './preferences-store';

export function saveMessagingChannelListening({
  channel,
  listening,
}: MessagingChannelListeningRequest): Promise<PreferencesData> {
  return updatePreferencesFile((current) =>
    messagingChannelListeningPatch(current, channel, listening),
  );
}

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
