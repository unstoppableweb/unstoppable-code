import { parseBotMode, type BotMode } from '@canopy/protocol/bots/bot-mode';
import { broadcastPreferencesChanged } from '../lib/preferences-broadcast';
import { updatePreferencesFile } from '../lib/preferences-store';
import { notifyBotModeChanged } from './registry-change-events';

export async function saveOrchestratorBotMode(
  mode: BotMode,
): Promise<BotMode | undefined> {
  const saved = await updatePreferencesFile(() => ({
    appAdvisorBotMode: mode,
  }));
  broadcastPreferencesChanged();
  notifyBotModeChanged();
  return parseBotMode(saved.appAdvisorBotMode);
}
