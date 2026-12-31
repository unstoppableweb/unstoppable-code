import { useEffect, useMemo } from 'react';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import { botModeReadiness } from '@canopy/protocol/bots/bot-mode-step-block';
import type { BotModeScheduleImpactItem } from '@canopy/ui-app/bots';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { useAutomationsStore } from '@/stores/automationsStore';

export function useBotModeScheduleImpact(
  botId: string,
  mode: BotMode | null,
): readonly BotModeScheduleImpactItem[] {
  const activities = useAutomationsStore((state) => state.activities);
  useEffect(() => {
    const store = useAutomationsStore.getState();
    const unsubscribe = store.subscribeBridge();
    if (!store.hydrated && !store.loading) void store.hydrate();
    return unsubscribe;
  }, []);
  const scope = useAutomationScope();
  return useMemo((): readonly BotModeScheduleImpactItem[] => {
    if (mode === null) return [];
    const items: BotModeScheduleImpactItem[] = [];
    for (const activity of activities) {
      const facts = activity.botModeRun;
      if (facts === undefined || !facts.bots.includes(botId)) continue;
      if (!scope.inContext(activity)) continue;
      const readiness = botModeReadiness(facts, (bot) =>
        bot === botId ? mode : 'autopilot',
      );
      if (readiness.kind !== 'needs-mode') continue;
      items.push({
        id: activity.id,
        name: activity.name,
        requiredMode: readiness.requiredMode,
        enabled: activity.enabled,
      });
    }
    return items;
  }, [activities, botId, mode, scope]);
}

export function openBotModeImpactSchedule(activityId: string): void {
  void openAgentArtifactNavigation({ kind: 'automation_editor', activityId });
}
