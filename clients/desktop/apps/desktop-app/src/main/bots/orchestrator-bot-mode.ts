import { parseBotMode, type BotMode } from '@canopy/protocol/bots/bot-mode';
import { broadcastPreferencesChanged } from '../lib/preferences-broadcast';
import { updatePreferencesFile } from '../lib/preferences-store';

export async function saveOrchestratorBotMode(
  mode: BotMode,
): Promise<BotMode | undefined> {
  const saved = await updatePreferencesFile(() => ({
    appAdvisorBotMode: mode,
  }));
  broadcastPreferencesChanged();
  return parseBotMode(saved.appAdvisorBotMode);
}
