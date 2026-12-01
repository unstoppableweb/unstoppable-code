import {
  findActiveCustomBot,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useActiveBotProjectId } from '@/lib/bots/active-bot';
import {
  customBotIdForProject,
  readShownCustomBotId,
} from '@/lib/bots/bot-workspace';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';

/** The custom Bot a project names, while Bots is on and the Bot is active. */
export function useCustomBotForProject(projectId: string): BotRecord | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  return botsEnabled
    ? findActiveCustomBot(snapshot, customBotIdForProject(projectId))
    : null;
}

/** Bot renderer: the custom Bot it shows, or `null` for the default Bot. */
export function useActiveCustomBot(): BotRecord | null {
  return useCustomBotForProject(useActiveBotProjectId());
}

/**
 * Main window: the custom Bot the Bot renderer last reported it shows, or
 * `null` for the default Bot. Callers decide whether the Bot page is open.
 */
export function useShownCustomBot(): BotRecord | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  const botId = useCurrentUiStateStore((state) =>
    readShownCustomBotId(state.slices['appAdvisor.window']),
  );
  return botsEnabled ? findActiveCustomBot(snapshot, botId) : null;
}
