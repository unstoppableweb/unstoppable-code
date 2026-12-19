/**
 * CAN-10162 R5: the schedules a Bot's mode keeps from running on their
 * own, from the preflight facts main puts on the windows' list. They are
 * the schedules whose runs carry this Bot (a schedule it wrote, until a
 * person takes it over), whatever their target, so moving a schedule's
 * target never hides one. Read against `mode`, the Bot's mode now or the
 * one just chosen; another Bot in the same run is left out here, as this
 * reads only what this Bot's mode decides.
 */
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

/** Opens a schedule in the Workflows editor, where it pauses or changes. */
export function openBotModeImpactSchedule(activityId: string): void {
  void openAgentArtifactNavigation({ kind: 'automation_editor', activityId });
}
