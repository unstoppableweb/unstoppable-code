/**
 * CAN-10427: the one writer of the Orchestrator's own Bot mode. A custom Bot
 * keeps its mode in its settings file; the Orchestrator has none, so its
 * mode is the `appAdvisorBotMode` preference, beside its other own settings
 * (read by `readOrchestratorBotMode` in `./bot-mode`).
 *
 * Main's `bots:settings:save` `botMode` handler is the only caller: every
 * caller-supplied preferences save drops the key
 * (`CONFIG_DOCUMENT_DROPPED_KEYS`), and this write takes main's internal
 * route.
 */
import { parseBotMode, type BotMode } from '@canopy/protocol/bots/bot-mode';
import { broadcastPreferencesChanged } from '../lib/preferences-broadcast';
import { updatePreferencesFile } from '../lib/preferences-store';

/**
 * Stores the Orchestrator's own mode and tells every window, whose Bot mode
 * reads run again on `preferencesChanged`. Resolves to the stored mode.
 */
export async function saveOrchestratorBotMode(
  mode: BotMode,
): Promise<BotMode | undefined> {
  const saved = await updatePreferencesFile(() => ({
    appAdvisorBotMode: mode,
  }));
  // Windows read again; no snapshot is pushed, so a window save still in
  // flight never meets an older one.
  broadcastPreferencesChanged();
  return parseBotMode(saved.appAdvisorBotMode);
}
