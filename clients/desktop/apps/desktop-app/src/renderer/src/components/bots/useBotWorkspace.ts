import {
  findActiveCustomBot,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { useActiveBotProjectId } from '@/lib/bots/active-bot';
import {
  customBotIdForProject,
  findPrimaryPresentationBot,
  readShownCustomBotId,
} from '@/lib/bots/bot-workspace';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export function useCustomBotForProject(projectId: string): BotRecord | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  return botsEnabled
    ? findActiveCustomBot(snapshot, customBotIdForProject(projectId))
    : null;
}

export function usePrimaryPresentationBot(
  projectId: string | null,
): BotRecord | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  return botsEnabled ? findPrimaryPresentationBot(snapshot, projectId) : null;
}

export function useActivePrimaryPresentationBot(): BotRecord | null {
  return usePrimaryPresentationBot(
    useStandaloneChatStore((state) => state.scopedWorkspaceId),
  );
}

export function useActiveCustomBot(): BotRecord | null {
  return useCustomBotForProject(useActiveBotProjectId());
}

export function useShownBotId(): BotId {
  return useCurrentUiStateStore(
    (state) =>
      readShownCustomBotId(state.slices['appAdvisor.window']) ??
      APP_ADVISOR_BOT_ID,
  );
}

export function useShownCustomBot(): BotRecord | null {
  const botsEnabled = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const snapshot = useSharedBotsSnapshot();
  const botId = useCurrentUiStateStore((state) =>
    readShownCustomBotId(state.slices['appAdvisor.window']),
  );
  return botsEnabled ? findActiveCustomBot(snapshot, botId) : null;
}
