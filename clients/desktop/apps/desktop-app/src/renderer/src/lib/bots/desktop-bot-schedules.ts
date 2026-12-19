/**
 * A custom Bot's Schedules tab on desktop (CAN-10513): the Bot's schedules
 * from the automations store, and the one way to act on each.
 *
 * - "Runs in this Bot" is the rule the Bots count and the Library's Bot
 *   filter use: main's target read (`useWorkflowTargetsRead`) and
 *   `workflowTargetsBot`, over the schedules of the selected context. Rows
 *   are S1's `botScheduleRows`, which leave a chat's own sends out.
 * - Live: the store's bridge re-renders a row when any window changes it, and
 *   the target read follows each new list.
 * - Writes are the Library's: `automations:update { id, enabled }`, and its
 *   automation-row Delete (`automationRowDeleteOptions`). One write per row
 *   at a time; a refusal shows main's words, never the person's input.
 * - Edit and New open the Workflows editor in the main window, as the Bot
 *   workspace's Workflows panel does.
 */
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
  /** This computer's IANA zone, which every schedule runs in. */
  readonly timeZone: string;
  readonly pendingIds: ReadonlySet<string>;
  readonly failure: string | null;
  readonly retry: () => void;
  readonly actions: BotScheduleActions;
}

const NO_IDS: ReadonlySet<string> = new Set();

/** Opens a schedule in the main window's Workflows editor. */
function openScheduleEditor(activityId: string): void {
  void openAgentArtifactNavigation({ kind: 'automation_editor', activityId });
}

/** A new schedule for `botId`, in the main window's Workflows editor. */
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
  /** Settings close before the editor opens, so it isn't hidden behind them. */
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

  // The ids with a write in flight: the ref admits, the state renders.
  const inFlight = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState(NO_IDS);
  const [failure, setFailure] = useState<string | null>(null);
  /** Sends one write for `id` unless one is already in flight. */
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
            // The store answers refusals; a throw is unexpected.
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
