import { useCallback, useEffect, useMemo } from 'react';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import { botModeReadiness } from '@canopy/protocol/bots/bot-mode-step-block';
import type { BotModeScheduleImpactItem } from '@canopy/ui-app/bots';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { useAutomationsStore } from '@/stores/automationsStore';

export function checkBotModeSchedules(): void {
  void useAutomationsStore.getState().hydrate({ joinInFlight: true });
}

interface ScheduleImpact {
  readonly items: readonly BotModeScheduleImpactItem[];
  readonly complete: boolean;
}

function useKnownScheduleImpactFor(
  botId: string,
): (mode: BotMode) => ScheduleImpact {
  const activities = useAutomationsStore((state) => state.activities);
  useEffect(() => {
    const store = useAutomationsStore.getState();
    const unsubscribe = store.subscribeBridge();
    if (!store.hydrated && !store.loading) void store.hydrate();
    return unsubscribe;
  }, []);
  const scope = useAutomationScope();
  return useCallback(
    (mode: BotMode): ScheduleImpact => {
      const items: BotModeScheduleImpactItem[] = [];
      let complete = true;
      for (const activity of activities) {
        const facts = activity.botModeRun;
        if (facts === undefined) {
          if (
            activity.enabled &&
            (activity.action.type === 'worktree_pipeline' ||
              activity.ownedPipeline !== undefined ||
              activity.workflowSchedule !== undefined)
          )
            complete = false;
          continue;
        }
        if (!facts.bots.includes(botId)) continue;
        const readiness = botModeReadiness(facts, (bot) =>
          bot === botId ? mode : 'autopilot',
        );
        if (activity.enabled && readiness.kind === 'checked-at-run')
          complete = false;
        if (readiness.kind !== 'needs-mode') continue;
        if (!scope.inContext(activity)) {
          if (activity.enabled) complete = false;
          continue;
        }
        items.push({
          id: activity.id,
          name: activity.name,
          requiredMode: readiness.requiredMode,
          enabled: activity.enabled,
        });
      }
      return { items, complete };
    },
    [activities, botId, scope],
  );
}

export function useBotModeScheduleImpactFor(
  botId: string,
): (mode: BotMode) => readonly BotModeScheduleImpactItem[] | null {
  const impactFor = useKnownScheduleImpactFor(botId);
  useEffect(checkBotModeSchedules, []);
  const upToDate = useAutomationsStore(
    (state) => state.hydrated && !state.loading && state.error === null,
  );
  return useCallback(
    (mode: BotMode) => {
      if (!upToDate) return null;
      const impact = impactFor(mode);
      return impact.complete ? impact.items : null;
    },
    [impactFor, upToDate],
  );
}

export function useBotModeScheduleImpact(
  botId: string,
  mode: BotMode | null,
): readonly BotModeScheduleImpactItem[] {
  const impactFor = useKnownScheduleImpactFor(botId);
  return useMemo(
    () => (mode === null ? [] : impactFor(mode).items),
    [impactFor, mode],
  );
}

export function openBotModeImpactSchedule(activityId: string): void {
  void openAgentArtifactNavigation({ kind: 'automation_editor', activityId });
}
