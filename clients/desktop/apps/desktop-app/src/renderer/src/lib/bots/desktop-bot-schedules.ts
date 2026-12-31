import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AutomationMutationResponse } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  botScheduleRows,
  type BotScheduleRow,
} from '@canopy/protocol/bots/bot-schedules';
import { workflowTargetsBot } from '@canopy/pipeline-interop/workflow-target';
import type {
  BotScheduleActions,
  BotSchedulesState,
} from '@canopy/ui-app/bots';
import { useMinuteClock } from '@canopy/ui-shared/lib/useMinuteClock';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { useWorkflowTargetsRead } from '@/components/workflows/library/useWorkflowLibraryRows';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import { automationRowDeleteOptions } from '@/lib/workflows/library-projection';
import { useAutomationsStore } from '@/stores/automationsStore';
import { detectChatStoreSurface } from '@/stores/chat/surface';
import { useNavigationStore } from '@/stores/navigationStore';

export interface DesktopBotSchedules {
  readonly schedules: BotSchedulesState;
  readonly now: number;
  readonly timeZone: string;
  readonly pendingIds: ReadonlySet<string>;
  readonly failure: string | null;
  readonly retry: () => void;
  readonly actions: BotScheduleActions;
}

const NO_IDS: ReadonlySet<string> = new Set();

function openScheduleEditor(activityId: string): void {
  void openAgentArtifactNavigation({ kind: 'automation_editor', activityId });
}

function openScheduleDraft(botId: string): void {
  if (detectChatStoreSurface() === 'app-advisor') {
    window.api.appAdvisor
      .openWorkflowDraft({ botId })
      .catch(reportClientAppError);
    return;
  }
  useNavigationStore.getState().openAutomationDraft({ botId });
}

export function useDesktopBotSchedules(
  botId: string,
  closeSettings: () => void,
): DesktopBotSchedules {
  const activities = useAutomationsStore((state) => state.activities);
  const hydrated = useAutomationsStore((state) => state.hydrated);
  const loadError = useAutomationsStore((state) => state.error);
  useEffect(() => {
    const store = useAutomationsStore.getState();
    const unsubscribe = store.subscribeBridge();
    if (!store.hydrated && !store.loading) void store.hydrate();
    return unsubscribe;
  }, []);
  const [attempt, setAttempt] = useState(0);
  const targets = useWorkflowTargetsRead(activities, true, attempt);
  const scope = useAutomationScope();
  const now = useMinuteClock();
  const rows = useMemo(
    (): readonly BotScheduleRow[] =>
      botScheduleRows(
        activities.filter(
          (activity) =>
            scope.inContext(activity) &&
            workflowTargetsBot(targets.targets.get(activity.id), botId),
        ),
        new Date(now),
      ),
    [activities, botId, now, scope, targets.targets],
  );
  const schedules = useMemo((): BotSchedulesState => {
    if (loadError !== null || targets.status === 'failed')
      return { status: 'unreadable' };
    if (!hydrated || targets.status === 'loading') return { status: 'loading' };
    return { status: 'ok', rows };
  }, [hydrated, loadError, rows, targets.status]);

  const inFlight = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState(NO_IDS);
  const [failure, setFailure] = useState<string | null>(null);
  const write = useCallback(
    (id: string, send: () => Promise<AutomationMutationResponse>): void => {
      if (inFlight.current.has(id)) return;
      inFlight.current.add(id);
      setPendingIds(new Set(inFlight.current));
      setFailure(null);
      void send()
        .then(
          (response) => {
            if (!response.ok) setFailure(response.error);
          },
          (error: unknown) => {
            reportClientAppError(error);
          },
        )
        .finally(() => {
          inFlight.current.delete(id);
          setPendingIds(new Set(inFlight.current));
        });
    },
    [],
  );

  const actions = useMemo(
    (): BotScheduleActions => ({
      setEnabled: (id, enabled): void =>
        write(id, () =>
          useAutomationsStore.getState().updateActivity({ id, enabled }),
        ),
      review: (id): void => {
        closeSettings();
        openScheduleEditor(id);
      },
      edit: (id): void => {
        closeSettings();
        openScheduleEditor(id);
      },
      remove: (id): void => {
        const store = useAutomationsStore.getState();
        const activity = store.activities.find((entry) => entry.id === id);
        if (activity === undefined) return;
        write(id, () =>
          store.deleteActivity(id, automationRowDeleteOptions(activity)),
        );
      },
      create: (): void => {
        closeSettings();
        openScheduleDraft(botId);
      },
    }),
    [botId, closeSettings, write],
  );

  const retry = useCallback((): void => {
    const store = useAutomationsStore.getState();
    if (store.error !== null || !store.hydrated) void store.hydrate();
    setAttempt((current) => current + 1);
  }, []);

  return {
    schedules,
    now,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    pendingIds,
    failure,
    retry,
    actions,
  };
}
