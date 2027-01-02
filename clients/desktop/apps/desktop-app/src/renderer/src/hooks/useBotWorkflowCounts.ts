import { useEffect, useMemo } from 'react';
import {
  deriveBotWorkflowCounts,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { useWorkflowTargets } from '@/components/workflows/library/useWorkflowLibraryRows';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { botWorkflowTargetEntries } from '@/lib/workflows/bot-workflow-counts';
import { useAutomationsStore } from '@/stores/automationsStore';

export function useBotWorkflowCounts(): ReadonlyMap<string, number> | null {
  const snapshot = useSharedBotsSnapshot();
  const botsOn = snapshot.status === 'ready';
  const activities = useAutomationsStore((state) => state.activities);
  useEffect(() => {
    if (!botsOn) return undefined;
    const store = useAutomationsStore.getState();
    const unsubscribe = store.subscribeBridge();
    if (!store.hydrated && !store.loading) void store.hydrate();
    return unsubscribe;
  }, [botsOn]);
  const scope = useAutomationScope();
  const targets = useWorkflowTargets(activities, botsOn);
  return useMemo(
    () =>
      deriveBotWorkflowCounts(
        snapshot,
        botWorkflowTargetEntries(activities.filter(scope.inContext), targets),
      ),
    [activities, scope, snapshot, targets],
  );
}
