import { requestBotModeReview } from '@/lib/bots/bot-mode-review';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefCallback,
} from 'react';
import { useCapabilities } from '@canopy/app-state';
import {
  availableWorkflowRunKinds,
  cloudExecutionIdOfRow,
  CloudPipelineRunDialog,
  EMPTY_WORKFLOW_LIBRARY_FILTERS,
  isCloudRunRowControl,
  sendCloudRunRowControl,
  WORKFLOW_RUN_STARTERS,
  WorkflowsRunsList,
  type WorkflowRunAction,
  type WorkflowRunRow,
  type WorkflowRunStarter,
  type WorkflowsRunsListProps,
} from '@canopy/ui-app/workflows';
import { ConfirmDialog } from '@canopy/ui-shared/components';
import { openPipelineExecutionFromUi } from '@/lib/panels/open-pipeline-execution';
import {
  cloudPipelineRunsStore,
  cloudRunControlKeys,
  cloudRunControlSession,
  cloudRunsInvoker,
  onCloudRunsAccountChange,
} from '@/lib/workflows/cloud-runs';
import { useExecutionFeedStore } from '@/lib/workflows/execution-feed';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { useAutomationsStore } from '@/stores/automationsStore';
import { ActionFailureBanner } from '@/components/shared/ActionFailureBanner';
import {
  failureDetails,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { usePipelineRunsStore } from '@/stores/pipelineRunsStore';
import { useWorkflowsViewStore } from '@/stores/workflowsViewStore';
import { usePipelineExecutionActions } from '../../activity/usePipelineExecutionActions';
import {
  openAutomationRunDestination,
  resolveAutomationRunDestination,
  resolveAvailableAutomationRunDestination,
} from '../../automations/resolveAutomationRunDestination';
import { jumpToWatcherSubscriberChat } from '../../watchers/jumpToWatcherSubscriberChat';
import { WatcherManagementModal } from '../../watchers/WatcherManagementModal';
import type { WorkflowRunFeed } from './useWorkflowRunFeed';

export const DESKTOP_RUN_STARTERS: readonly WorkflowRunStarter[] =
  WORKFLOW_RUN_STARTERS;

function showError(message: string, details?: string): void {
  raiseActionFailure('page:workflows', {
    source: 'workflows-run-action',
    message,
    details,
  });
}

export type WorkflowRunRowSources = Pick<
  WorkflowRunFeed,
  'executionsById' | 'runsById' | 'watchersById'
>;

// eslint-disable-next-line react-refresh/only-export-components
export function executionIdForWorkflowRunRow(
  row: WorkflowRunRow,
  executionsById: WorkflowRunRowSources['executionsById'],
): string | undefined {
  if (row.kind === 'pipeline') return row.summary.id;
  if (row.kind === 'automation' && row.linkedExecutionId !== undefined) {
    return executionsById.has(row.linkedExecutionId)
      ? row.linkedExecutionId
      : undefined;
  }
  return undefined;
}

export interface WorkflowRunRowActions {
  readonly openRow: (row: WorkflowRunRow) => void;
  readonly handleAction: (
    row: WorkflowRunRow,
    action: WorkflowRunAction,
  ) => void;
  readonly busyKeys: ReadonlySet<string>;
  readonly dialogAnchorRef: RefCallback<HTMLElement>;
  readonly dialogs: ReactNode;
  readonly actionFeedback: ReactNode;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useWorkflowRunRowActions(
  sources: WorkflowRunRowSources,
): WorkflowRunRowActions {
  const { executionsById, runsById, watchersById } = sources;
  const executionActions = usePipelineExecutionActions();
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const [inspectingWatcherId, setInspectingWatcherId] = useState<string | null>(
    null,
  );
  const [cancellingWatcherId, setCancellingWatcherId] = useState<string | null>(
    null,
  );
  const [watcherCancelError, setWatcherCancelError] = useState<string | null>(
    null,
  );
  const [watcherCancelBusy, setWatcherCancelBusy] = useState(false);
  const [openCloudRunId, setOpenCloudRunId] = useState<string | null>(null);
  const mounted = useRef(true);
  const shownCancelId = useRef<string | null>(null);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => onCloudRunsAccountChange(() => setOpenCloudRunId(null)), []);

  const withBusy = useCallback(
    async (key: string, action: () => Promise<void>): Promise<void> => {
      setBusyKeys((current) => new Set(current).add(key));
      try {
        await action();
      } catch (error) {
        raiseActionFailure('page:workflows', {
          source: 'workflows-run-action',
          message: "Couldn't finish that action on the run.",
          ...failureDetails(error),
        });
      } finally {
        setBusyKeys((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }
    },
    [],
  );

  const executionIdFor = useCallback(
    (row: WorkflowRunRow): string | undefined =>
      executionIdForWorkflowRunRow(row, executionsById),
    [executionsById],
  );

  const openAutomationRunResult = useCallback(
    (runId: string): void => {
      const run = runsById.get(runId);
      if (!run) return;
      void (async (): Promise<void> => {
        const destination = await resolveAvailableAutomationRunDestination(
          resolveAutomationRunDestination(run),
        );
        if (destination.kind === 'none') {
          showError(destination.reason);
          return;
        }
        const result = await openAutomationRunDestination(destination);
        if (!result.ok) showError(result.error);
      })();
    },
    [runsById],
  );

  const openRow = useCallback(
    (row: WorkflowRunRow): void => {
      if (row.kind === 'watcher') {
        setInspectingWatcherId(row.watcherId);
        return;
      }
      const cloudExecutionId = cloudExecutionIdOfRow(row);
      if (cloudExecutionId !== undefined) {
        setOpenCloudRunId(cloudExecutionId);
        return;
      }
      const executionId = executionIdFor(row);
      if (executionId !== undefined) {
        void openPipelineExecutionFromUi({ executionId });
        return;
      }
      if (row.kind !== 'automation') return;
      openAutomationRunResult(row.runId);
    },
    [executionIdFor, openAutomationRunResult],
  );

  const openInLibrary = useCallback((row: WorkflowRunRow): void => {
    const activity =
      row.kind === 'automation'
        ? useAutomationsStore
            .getState()
            .activities.find((candidate) => candidate.id === row.activityId)
        : undefined;
    useWorkflowsViewStore.getState().setLibraryFilters({
      ...EMPTY_WORKFLOW_LIBRARY_FILTERS,
      query: activity?.name ?? row.name,
    });
    useNavigationStore.getState().navigate('workflows-library');
  }, []);

  const handleCloudAction = useCallback(
    (
      row: WorkflowRunRow,
      executionId: string,
      action: WorkflowRunAction,
    ): void => {
      if (action === 'respond' || action === 'inspect') {
        setOpenCloudRunId(executionId);
        return;
      }
      if (!isCloudRunRowControl(action)) return;
      const session = cloudRunControlSession(executionId);
      if (session === null) return;
      void withBusy(row.key, () => sendCloudRunRowControl(session, action));
    },
    [withBusy],
  );

  const handleAction = useCallback(
    (row: WorkflowRunRow, action: WorkflowRunAction): void => {
      const cloudExecutionId = cloudExecutionIdOfRow(row);
      if (cloudExecutionId !== undefined) {
        handleCloudAction(row, cloudExecutionId, action);
        return;
      }
      const executionId = executionIdFor(row);
      switch (action) {
        case 'respond':
        case 'inspect':
          openRow(row);
          return;
        case 'open-library':
          openInLibrary(row);
          return;
        case 'open-workflow':
          if (row.kind !== 'automation') return;
          useNavigationStore.getState().openAutomationEdit({
            activityId: row.activityId,
            runId: row.runId,
          });
          return;
        case 'go-to-chat': {
          if (row.kind === 'automation') {
            openAutomationRunResult(row.runId);
            return;
          }
          if (row.kind !== 'watcher') return;
          const watcher = watchersById.get(row.watcherId);
          if (!watcher) return;
          const result = jumpToWatcherSubscriberChat(watcher);
          if (!result.ok) showError(result.error);
          return;
        }
        case 'cancel':
          if (row.kind === 'watcher') {
            setWatcherCancelError(null);
            setCancellingWatcherId(row.watcherId);
            return;
          }
          void withBusy(row.key, async () => {
            if (executionId !== undefined) {
              await executionActions.cancel(executionId);
              return;
            }
            if (row.kind !== 'automation') return;
            const response = await useAutomationsStore
              .getState()
              .cancelRun(row.runId);
            if (!response.ok) {
              showError(response.error);
            }
          });
          return;
        case 'edit-limit':
          useNavigationStore.getState().openSettings('performance', {
            scrollTo: 'settings-max-active-pipelines',
          });
          return;
        case 'review-bot-mode': {
          const botId = row.attention?.botId;
          if (botId === undefined || botId === null) return;
          requestBotModeReview({ botId, workflowName: row.name });
          return;
        }
        case 'retry':
          if (executionId === undefined) return;
          void withBusy(row.key, () => executionActions.retry(executionId));
          return;
        case 'rerun':
          if (executionId === undefined) return;
          void withBusy(row.key, () => executionActions.rerun(executionId));
          return;
        case 'hide':
          if (executionId === undefined) return;
          void withBusy(row.key, async () => {
            const result = await usePipelineRunsStore
              .getState()
              .setExecutionHidden(executionId, true);
            if (result.success) {
              useExecutionFeedStore.getState().setHidden(executionId, true);
            } else {
              showError("Couldn't hide the run.", result.details);
            }
          });
          return;
      }
    },
    [
      executionActions,
      executionIdFor,
      handleCloudAction,
      watchersById,
      openAutomationRunResult,
      openInLibrary,
      openRow,
      withBusy,
    ],
  );

  const inspectingWatcher =
    inspectingWatcherId !== null
      ? watchersById.get(inspectingWatcherId)
      : undefined;
  const cancellingWatcher =
    cancellingWatcherId !== null
      ? watchersById.get(cancellingWatcherId)
      : undefined;
  shownCancelId.current = cancellingWatcher?.id ?? null;

  const cloudInvoker = cloudRunsInvoker();
  const dialogs = (
    <>
      {executionActions.dialogs}
      {openCloudRunId !== null && cloudInvoker !== null && (
        <CloudPipelineRunDialog
          key={openCloudRunId}
          invoker={cloudInvoker}
          executionId={openCloudRunId}
          onClose={(): void => setOpenCloudRunId(null)}
          onOpenRun={setOpenCloudRunId}
          onView={(view): void => cloudPipelineRunsStore()?.upsert(view)}
          controlKeys={cloudRunControlKeys}
        />
      )}
      {inspectingWatcher && (
        <WatcherManagementModal
          title="Watcher"
          emptyMessage="This watcher is no longer available."
          watchers={[inspectingWatcher]}
          onClose={(): void => setInspectingWatcherId(null)}
        />
      )}
      {cancellingWatcher && (
        <ConfirmDialog
          title="Cancel this watcher?"
          message={`"${cancellingWatcher.label}" stops watching and leaves this list. The chat it reports to is not told.`}
          confirmLabel="Cancel watcher"
          busyLabel="Canceling…"
          busy={watcherCancelBusy}
          errorMessage={watcherCancelError}
          errorSource="workflow-run-watcher-cancel"
          destructive
          dataTestId="workflows-runs-cancel-watcher"
          onCancel={(): void => setCancellingWatcherId(null)}
          onConfirm={(): void => {
            setWatcherCancelBusy(true);
            setWatcherCancelError(null);
            const watcherId = cancellingWatcher.id;
            void useAppAdvisorWatchersStore
              .getState()
              .deleteWatcher(watcherId)
              .then(
                (result) => {
                  if (result.ok) {
                    setCancellingWatcherId(null);
                    return;
                  }
                  if (!mounted.current || shownCancelId.current !== watcherId)
                    return;
                  setWatcherCancelError(result.error);
                  useAppAdvisorWatchersStore.setState((state) => {
                    if (!(watcherId in state.deleteErrors)) return {};
                    const deleteErrors = { ...state.deleteErrors };
                    delete deleteErrors[watcherId];
                    return { deleteErrors };
                  });
                },
                (error: unknown) => {
                  setWatcherCancelError(
                    error instanceof Error ? error.message : String(error),
                  );
                },
              )
              .finally(() => setWatcherCancelBusy(false));
          }}
        />
      )}
    </>
  );

  return {
    openRow,
    handleAction,
    busyKeys,
    dialogAnchorRef: executionActions.dialogAnchorRef,
    actionFeedback: (
      <>
        {executionActions.renderActionError()}
        <ActionFailureBanner place="page:workflows" />
      </>
    ),
    dialogs,
  };
}

export type WorkflowRunsListProps = Omit<
  WorkflowsRunsListProps,
  'kinds' | 'starters'
> &
  Partial<Pick<WorkflowsRunsListProps, 'kinds' | 'starters'>>;

export function WorkflowRunsList({
  kinds,
  starters = DESKTOP_RUN_STARTERS,
  ...props
}: WorkflowRunsListProps): JSX.Element {
  const capabilities = useCapabilities();
  const capabilityKinds = useMemo(
    () => availableWorkflowRunKinds(capabilities),
    [capabilities],
  );
  return (
    <WorkflowsRunsList
      {...props}
      kinds={kinds ?? capabilityKinds}
      starters={starters}
    />
  );
}
