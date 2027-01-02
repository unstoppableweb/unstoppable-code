import {
  failureDetails,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import {
  automationRowDeleteOptions,
  pipelineShareLinkItemId,
  scheduledUserPipeline,
  workflowCallerCount,
  workflowDeleteMessage,
  workflowDeletePlan,
} from '@/lib/workflows/library-projection';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type JSX,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { useCapabilities } from '@canopy/app-state';
import { useResourceContext } from '@canopy/ui-app/capability';
import {
  availableWorkflowTriggerKinds,
  countLibraryFacets,
  filterLibraryRows,
  sortLibraryRows,
  useShownLibraryFilters,
  WorkflowsLibraryEmptyState,
  WorkflowsLibraryOtherWorktreesHint,
  WorkflowsLibraryProjectScopeLine,
  WorkflowsLibraryTable,
  WorkflowsLibraryTableSkeleton,
  WorkflowsLibrarySelectionToolbar,
  WorkflowsLibraryToolbar,
  useWorkflowsLibrarySelection,
  type WorkflowLibraryAction,
  type WorkflowLibraryProjectScope,
  type WorkflowLibraryRow,
} from '@canopy/ui-app/workflows';
import {
  AutoplayIcon,
  CirclePauseIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  ConfirmDialog,
  DelayedLoadingPlaceholder,
  ErrorBanner,
  ErrorState,
  Notice,
  useRetry,
  type ActionMenuItem,
  type SelectionToolbarInlineAction,
} from '@canopy/ui-shared/components';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { copyTextToClipboard } from '@/lib/clipboard';
import { resolveCloudOrigin, useCloudOrigin } from '@/lib/cloud-origin';
import {
  marketplaceShareLink,
  marketplaceLinkAccess,
  copyMarketplaceLink,
} from '@canopy/ui-app/sharing';
import { postShareToast } from '@/lib/share-toast';
import { openPipelineRuns } from '@/lib/workflows/open-pipeline-runs';
import { automationLibraryKey } from '@/lib/workflows/run-feed';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkflowsViewStore } from '@/stores/workflowsViewStore';
import { automationRunHoldsActivity } from '@canopy/desktop-shared/lib/automation-run-phase';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { AutomationMutationResponse } from '@canopy/desktop-shared/types';
import type { AutomationsPageBodyApi } from '../../pages/AutomationsPage';
import type { PipelinesPageListApi } from '../../pages/PipelinesPage';
import type {
  WorkflowLibraryData,
  WorkflowLibraryTarget,
} from './useWorkflowLibraryRows';
import { revealedPipelineRowKey } from './revealedPipelineRowKey';
import { useOtherWorktreeProjectPipelineCount } from './useOtherWorktreeProjectPipelines';
import {
  cloudScheduleUnselectableReason,
  enqueueBulkEnable,
  liveLibrary,
  OPEN_LIBRARY,
  registerLiveLibrary,
  switchTarget,
  type BulkEnableFailure,
  type LiveLibraryBulk,
  type RowSwitch,
} from './bulk-enable';

type LibraryBulkAction = 'bulk-turn-on' | 'bulk-turn-off';

function hasOwnSwitch(row: WorkflowLibraryRow): boolean {
  return row.enabled !== undefined && row.actions.includes('toggle');
}

function retryInLibrary(
  title: string,
  run: (library: LiveLibraryBulk) => Promise<void>,
): () => Promise<void> {
  const retry = (): Promise<void> => {
    const library = liveLibrary();
    if (library !== undefined) return run(library);
    raiseRowFailure(title, { hint: OPEN_LIBRARY }, retry);
    return Promise.resolve();
  };
  return retry;
}

function workflowCount(count: number): string {
  return count === 1 ? '1 workflow' : `${String(count)} workflows`;
}

const COMPACT_WIDTH_PX = 880;

const REVEAL_FRAME_ATTEMPTS = 10;

export interface WorkflowsLibraryTabProps {
  readonly data: WorkflowLibraryData;
  readonly pipelines: PipelinesPageListApi;
  readonly automations: AutomationsPageBodyApi;
  readonly now: number;
  readonly onRunPipeline?: (pipelineId: string) => void;
  readonly newWorkflow?: ReactNode;
}

interface PendingDelete {
  readonly row: WorkflowLibraryRow;
  readonly target: WorkflowLibraryTarget;
}

interface LibraryLoadFailure {
  readonly scope: 'place' | 'part';
  readonly message: string;
}

const LIBRARY_LOAD_FAILED = "Couldn't load workflows.";
const LIBRARY_SHARED_LOAD_FAILED =
  "Couldn't load shared workflows. Yours are listed.";
const LIBRARY_PART_LOAD_FAILED =
  "Couldn't load some workflows. The rest are listed.";

function raiseRowFailure(
  title: string,
  reason: {
    readonly hint?: string | undefined;
    readonly caught?: unknown;
    readonly details?: string | undefined;
  },
  retry: () => Promise<void>,
): void {
  raiseActionFailure('page:workflows', {
    source: 'workflows-library-action',
    message:
      reason.hint === undefined ? `${title}.` : `${title}. ${reason.hint}`,
    ...(reason.caught === undefined
      ? { caught: new Error(reason.hint ?? 'Workflow action failed') }
      : failureDetails(reason.caught)),
    ...(reason.details === undefined ? {} : { details: reason.details }),
    retry,
  });
}

function switchFailureReason(
  failed: readonly BulkEnableFailure[],
): Parameters<typeof raiseRowFailure>[1] {
  const hinted = failed.find((failure) => failure.hint !== undefined);
  const raw = failed.filter((failure) => failure.error !== undefined);
  return {
    hint:
      hinted === undefined || failed.length === 1
        ? hinted?.hint
        : `${hinted.name}: ${hinted.hint ?? ''}`,
    ...(raw[0] === undefined
      ? {}
      : {
          caught: new Error(raw[0].error),
          details: raw
            .map((failure) => `${failure.name}: ${failure.error ?? ''}`)
            .join('\n'),
        }),
  };
}

async function runRowAction(
  setBusyKeys: Dispatch<SetStateAction<ReadonlySet<string>>>,
  key: string,
  failureTitle: string,
  action: () => Promise<void>,
): Promise<void> {
  setBusyKeys((current) => new Set(current).add(key));
  try {
    await action();
  } catch (error) {
    raiseRowFailure(failureTitle, { caught: error }, () =>
      runRowAction(setBusyKeys, key, failureTitle, action),
    );
  } finally {
    setBusyKeys((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }
}

function throwIfAutomationFailed(result: AutomationMutationResponse): void {
  if (result.ok) return;
  useAutomationsStore.getState().clearMutationError();
  throw new Error(result.error);
}

export function WorkflowsLibraryTab({
  data,
  pipelines,
  automations,
  now,
  onRunPipeline,
  newWorkflow,
}: WorkflowsLibraryTabProps): JSX.Element {
  const capabilities = useCapabilities();
  const { personalOrganizationId } = useResourceContext();
  const filters = useShownLibraryFilters(
    useWorkflowsViewStore((state) => state.libraryFilters),
  );
  const sort = useWorkflowsViewStore((state) => state.librarySort);
  const collapsedGroups = useWorkflowsViewStore(
    (state) => state.libraryCollapsedGroups,
  );
  const setCollapsedGroups = useWorkflowsViewStore(
    (state) => state.setLibraryCollapsedGroups,
  );
  const setFilters = useWorkflowsViewStore((state) => state.setLibraryFilters);
  const setSort = useWorkflowsViewStore((state) => state.setLibrarySort);
  const clearFilters = useWorkflowsViewStore(
    (state) => state.clearLibraryFilters,
  );

  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(
    null,
  );
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width === undefined) return;
      setCompact(width < COMPACT_WIDTH_PX);
    });
    observer.observe(element);
    return (): void => observer.disconnect();
  }, []);

  const { rows, targets } = data;

  const reloadFailed = useCallback(async (): Promise<void> => {
    await Promise.all([
      automations.error !== null ? automations.reload() : undefined,
      pipelines.error !== null ? pipelines.refresh() : undefined,
      data.sharedLoadFailed ? data.refreshSharedAutomations() : undefined,
      data.sharedLoadFailed ? pipelines.refreshSharedList() : undefined,
    ]);
  }, [automations, data, pipelines]);
  const loadRetry = useRetry(reloadFailed);
  const loadFailure = useMemo((): LibraryLoadFailure | null => {
    const automationsFailed = automations.error !== null;
    const pipelinesFailed = pipelines.error !== null;
    if (automationsFailed && pipelinesFailed && rows.length === 0) {
      return { scope: 'place', message: LIBRARY_LOAD_FAILED };
    }
    if (automationsFailed || pipelinesFailed) {
      return { scope: 'part', message: LIBRARY_PART_LOAD_FAILED };
    }
    if (data.sharedLoadFailed) {
      return { scope: 'part', message: LIBRARY_SHARED_LOAD_FAILED };
    }
    return null;
  }, [automations.error, data.sharedLoadFailed, pipelines.error, rows.length]);
  const [retriedFailure, setRetriedFailure] =
    useState<LibraryLoadFailure | null>(null);
  const shownFailure =
    loadFailure ?? (loadRetry.retrying ? retriedFailure : null);
  const firstLoad = shownFailure?.scope !== 'place' && data.loading;
  const retryLoad = (): void => {
    setRetriedFailure(shownFailure);
    loadRetry.retry();
  };
  const counts = useMemo(() => countLibraryFacets(rows), [rows]);
  const sorted = useMemo(
    () => sortLibraryRows(filterLibraryRows(rows, filters), sort),
    [filters, rows, sort],
  );
  const cloudOrigin = useCloudOrigin();
  const visibleRows = useMemo(
    () =>
      sorted.map((row) => {
        if (!row.actions.includes('copy-link')) return row;
        const target = targets.get(row.key);
        const itemId =
          target?.kind === 'pipeline'
            ? pipelineShareLinkItemId(target.pipeline)
            : undefined;
        return marketplaceShareLink(cloudOrigin, 'pipeline', itemId)
          ? row
          : {
              ...row,
              actions: row.actions.filter((action) => action !== 'copy-link'),
            };
      }),
    [cloudOrigin, sorted, targets],
  );
  const projectOptions = useMemo(
    () =>
      automations.scope.projectsInContext.map((project) => ({
        id: project.id,
        name: getWorkspaceDisplayName(project),
      })),
    [automations.scope.projectsInContext],
  );
  const triggers = useMemo(
    () => availableWorkflowTriggerKinds(capabilities),
    [capabilities],
  );

  const pendingPipelineReveal = useNavigationStore(
    (state) => state.pendingPipelineReveal,
  );
  const [revealedPipelineId, setRevealedPipelineId] = useState<string | null>(
    null,
  );
  const refreshPipelines = pipelines.refresh;
  useEffect(() => {
    if (!pendingPipelineReveal) return;
    useNavigationStore.getState().consumePipelineReveal();
    setRevealedPipelineId(pendingPipelineReveal.pipelineId);
    void refreshPipelines();
  }, [pendingPipelineReveal, refreshPipelines]);
  const revealedPipelineKey = useMemo(
    () =>
      revealedPipelineId === null
        ? null
        : revealedPipelineRowKey(
            targets,
            revealedPipelineId,
            new Set(rows.map((row) => row.key)),
          ),
    [revealedPipelineId, rows, targets],
  );

  const revealedKey =
    automations.revealedActivityId !== null
      ? automationLibraryKey(automations.revealedActivityId)
      : revealedPipelineKey;
  const revealAppliedRef = useRef<string | null>(null);
  useEffect(() => {
    if (revealedKey === null) {
      revealAppliedRef.current = null;
      return;
    }
    if (revealAppliedRef.current === revealedKey) return;
    if (!rows.some((row) => row.key === revealedKey)) return;
    revealAppliedRef.current = revealedKey;
    clearFilters();
  }, [clearFilters, revealedKey, rows]);

  const focusedRevealRef = useRef<string | null>(null);
  const revealedListed =
    revealedKey !== null && sorted.some((row) => row.key === revealedKey);
  useEffect(() => {
    if (revealedKey === null) {
      focusedRevealRef.current = null;
      return undefined;
    }
    if (!revealedListed || focusedRevealRef.current === revealedKey) {
      return undefined;
    }
    let frame = 0;
    let attempts = 0;
    const look = (): void => {
      const row = containerRef.current?.querySelector<HTMLElement>(
        '[data-highlighted="true"]',
      );
      if (!row) {
        attempts += 1;
        if (attempts < REVEAL_FRAME_ATTEMPTS)
          frame = window.requestAnimationFrame(look);
        return;
      }
      focusedRevealRef.current = revealedKey;
      row.scrollIntoView?.({ block: 'center' });
      row.focus({ preventScroll: true });
    };
    frame = window.requestAnimationFrame(look);
    return (): void => window.cancelAnimationFrame(frame);
  }, [revealedKey, revealedListed]);

  const withBusy = useCallback(
    (
      key: string,
      failureTitle: string,
      action: () => Promise<void>,
    ): Promise<void> => runRowAction(setBusyKeys, key, failureTitle, action),
    [],
  );

  const openShareInMarketplace = useCallback((name: string): void => {
    useNavigationStore.getState().openPluginsNavigation({
      kind: 'marketplace-browse',
      query: name,
      tab: 'workflow',
    });
  }, []);

  const openRow = useCallback(
    (row: WorkflowLibraryRow): void => {
      const target = targets.get(row.key);
      if (!target) return;
      automations.endReveal();
      switch (target.kind) {
        case 'automation':
          automations.beginEdit(target.activity);
          return;
        case 'pipeline':
          pipelines.edit(target.pipeline);
          return;
        case 'shared-automation':
          useNavigationStore.getState().openWorkflowEdit({
            kind: 'shared-automation',
            remoteId: target.share.id,
            name: target.share.name,
          });
          return;
      }
    },
    [automations, pipelines, targets],
  );

  const viewRuns = useCallback(
    (row: WorkflowLibraryRow, target: WorkflowLibraryTarget): void => {
      if (target.kind === 'automation') {
        automations.beginView(target.activity);
        return;
      }
      openPipelineRuns(row.name);
    },
    [automations],
  );

  const runsInCloud = useCallback(
    (row: WorkflowLibraryRow): boolean => {
      const target = targets.get(row.key);
      return (
        target?.kind === 'automation' &&
        target.activity.cloudSchedule !== undefined
      );
    },
    [targets],
  );
  const isBulkSelectable = useCallback(
    (row: WorkflowLibraryRow): boolean =>
      hasOwnSwitch(row) && !runsInCloud(row),
    [runsInCloud],
  );
  const bulkUnselectableReason = useCallback(
    (row: WorkflowLibraryRow): string | undefined => {
      if (!hasOwnSwitch(row)) return undefined;
      const target = targets.get(row.key);
      return target?.kind === 'automation' &&
        target.activity.cloudSchedule !== undefined
        ? cloudScheduleUnselectableReason(target.activity.cloudSchedule)
        : undefined;
    },
    [targets],
  );
  const rowsByKey = useMemo(
    () => new Map(rows.map((row) => [row.key, row])),
    [rows],
  );
  const selection = useWorkflowsLibrarySelection({
    rows,
    isSelectable: isBulkSelectable,
    hostUnselectableReason: bulkUnselectableReason,
  });
  const markRowBusy = useCallback((key: string, busy: boolean): void => {
    setBusyKeys((current) => {
      const next = new Set(current);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const switchOf = useCallback(
    (key: string): RowSwitch | undefined => {
      const row = rowsByKey.get(key);
      const target = targets.get(key);
      if (row === undefined || target === undefined) return undefined;
      const base = {
        row,
        ownSwitch: hasOwnSwitch(row),
        bulkSelectable: isBulkSelectable(row),
      };
      if (target.kind === 'automation')
        return {
          ...base,
          write: async (enabled) => {
            const result = await automations.setEnabled(
              target.activity,
              enabled,
            );
            if (result.ok) return { ok: true };
            useAutomationsStore.getState().clearMutationError();
            return { ok: false, error: result.error };
          },
        };
      if (target.kind === 'pipeline')
        return {
          ...base,
          write: (enabled) =>
            pipelines.setPipelineEnabled(target.pipeline.id, enabled, {
              reportsFailure: true,
            }),
        };
      return undefined;
    },
    [automations, isBulkSelectable, pipelines, rowsByKey, targets],
  );
  const switchOfRef = useRef(switchOf);
  switchOfRef.current = switchOf;
  const { enterWith: enterSelectionWith, replace: replaceSelection } =
    selection;
  const reselectRef = useRef<(keys: readonly string[]) => void>(
    () => undefined,
  );
  reselectRef.current = (keys: readonly string[]): void => {
    const [first] = keys;
    if (first === undefined) return;
    enterSelectionWith(first);
    replaceSelection(keys);
  };
  const { replace: keepSelected } = selection;
  const selectedKeysRef = useRef<readonly string[]>([]);
  selectedKeysRef.current = selection.selectedRows.map((row) => row.key);
  const [bulkPending, setBulkPending] = useState(0);
  const setSelectedEnabledRef = useRef<
    (selected: readonly WorkflowLibraryRow[], enabled: boolean) => Promise<void>
  >(() => Promise.resolve());
  const setSelectedEnabled = useCallback(
    async (
      selected: readonly WorkflowLibraryRow[],
      enabled: boolean,
    ): Promise<void> => {
      setBulkPending((count) => count + 1);
      try {
        const outcome = await enqueueBulkEnable(
          selected.map((row) => switchTarget(row, true)),
          enabled,
          markRowBusy,
        );
        if (mounted.current) {
          const changed = new Set(outcome.succeeded);
          keepSelected(
            selectedKeysRef.current.filter((key) => !changed.has(key)),
          );
        }
        const [first] = outcome.failed;
        if (first === undefined) return;
        const failedRows = selected.filter((row) =>
          outcome.failed.some((failure) => failure.key === row.key),
        );
        const failedName =
          outcome.failed.length === 1
            ? first.name
            : workflowCount(outcome.failed.length);
        const title = enabled
          ? `Couldn't turn on ${failedName}`
          : `Couldn't turn off ${failedName}`;
        raiseRowFailure(
          title,
          switchFailureReason(outcome.failed),
          retryInLibrary(title, (library) => {
            library.reselect(failedRows.map((row) => row.key));
            return library.setSelectedEnabled(failedRows, enabled);
          }),
        );
      } finally {
        if (mounted.current) setBulkPending((count) => count - 1);
      }
    },
    [keepSelected, markRowBusy],
  );
  setSelectedEnabledRef.current = setSelectedEnabled;
  const setRowEnabledRef = useRef<
    (row: WorkflowLibraryRow, enabled: boolean) => Promise<void>
  >(() => Promise.resolve());
  const setRowEnabled = useCallback(
    async (row: WorkflowLibraryRow, enabled: boolean): Promise<void> => {
      const outcome = await enqueueBulkEnable(
        [switchTarget(row, false)],
        enabled,
        markRowBusy,
      );
      const [failure] = outcome.failed;
      if (failure === undefined) return;
      const title = enabled
        ? `Couldn't turn on ${failure.name}`
        : `Couldn't turn off ${failure.name}`;
      raiseRowFailure(
        title,
        switchFailureReason([failure]),
        retryInLibrary(title, (library) => library.setRowEnabled(row, enabled)),
      );
    },
    [markRowBusy],
  );
  setRowEnabledRef.current = setRowEnabled;
  useEffect(() => {
    const live: LiveLibraryBulk = {
      setSelectedEnabled: (rows, enabled) =>
        setSelectedEnabledRef.current(rows, enabled),
      setRowEnabled: (row, enabled) => setRowEnabledRef.current(row, enabled),
      switchOf: (key) => switchOfRef.current(key),
      reselect: (keys) => reselectRef.current(keys),
    };
    return registerLiveLibrary(live);
  }, []);
  const bulkBusy = bulkPending > 0;
  const selectedRows = selection.selectedRows;
  const selectedCount = selectedRows.length;
  const bulkItems = useMemo(
    (): ActionMenuItem<LibraryBulkAction>[] => [
      {
        key: 'bulk-turn-off',
        label: `Turn off ${workflowCount(selectedCount)}`,
        icon: <CirclePauseIcon />,
        disabled: bulkBusy || selectedCount === 0,
        onSelect: (): void => {
          void setSelectedEnabled(selectedRows, false);
        },
      },
      {
        key: 'bulk-turn-on',
        label: `Turn on ${workflowCount(selectedCount)}`,
        icon: <AutoplayIcon />,
        disabled: bulkBusy || selectedCount === 0,
        onSelect: (): void => {
          void setSelectedEnabled(selectedRows, true);
        },
      },
    ],
    [bulkBusy, selectedCount, selectedRows, setSelectedEnabled],
  );
  const bulkInline = useMemo(
    (): SelectionToolbarInlineAction<LibraryBulkAction>[] =>
      selectedCount > 0 && selectedRows.every((row) => row.enabled === false)
        ? [{ key: 'bulk-turn-on', icon: AutoplayIcon }]
        : [{ key: 'bulk-turn-off', icon: CirclePauseIcon }],
    [selectedCount, selectedRows],
  );

  const handleAction = useCallback(
    (row: WorkflowLibraryRow, action: WorkflowLibraryAction): void => {
      const target = targets.get(row.key);
      if (!target) return;
      switch (action) {
        case 'edit':
          openRow(row);
          return;
        case 'open-workflow': {
          if (target.kind !== 'automation') return;
          const pipeline = scheduledUserPipeline(
            target.activity,
            Array.from(targets.values()).flatMap((entry) =>
              entry.kind === 'pipeline' ? [entry.pipeline] : [],
            ),
          );
          if (!pipeline) return;
          automations.endReveal();
          pipelines.edit(pipeline);
          return;
        }
        case 'add':
          if (target.kind === 'shared-automation') {
            openShareInMarketplace(target.share.name);
          }
          return;
        case 'view-runs':
          viewRuns(row, target);
          return;
        case 'toggle':
          if (target.kind === 'automation' || target.kind === 'pipeline')
            void setRowEnabled(row, row.enabled === false);
          return;
        case 'run':
          if (target.kind === 'automation') {
            void withBusy(row.key, `Couldn't start ${row.name}`, async () => {
              throwIfAutomationFailed(
                await automations.runNow(target.activity),
              );
            });
          } else if (target.kind === 'pipeline') {
            onRunPipeline?.(target.pipeline.id);
          }
          return;
        case 'duplicate':
          if (target.kind === 'automation') {
            void withBusy(
              row.key,
              `Couldn't duplicate ${row.name}`,
              async () => {
                throwIfAutomationFailed(
                  await automations.duplicate(target.activity),
                );
              },
            );
          } else if (target.kind === 'pipeline') {
            void withBusy(row.key, `Couldn't duplicate ${row.name}`, () =>
              pipelines.duplicate(target.pipeline),
            );
          }
          return;
        case 'share':
          if (target.kind === 'automation') automations.share(target.activity);
          else if (target.kind === 'pipeline') pipelines.share(target.pipeline);
          return;
        case 'copy-link': {
          if (target.kind !== 'pipeline') return;
          const itemId = pipelineShareLinkItemId(target.pipeline);
          const access = marketplaceLinkAccess(
            target.pipeline,
            personalOrganizationId,
          );
          if (!itemId || !access) return;
          void withBusy(row.key, "Couldn't copy the share link", async () => {
            const url = marketplaceShareLink(
              await resolveCloudOrigin(),
              'pipeline',
              itemId,
            );
            if (
              !url ||
              !(await copyMarketplaceLink(url, access, {
                write: copyTextToClipboard,
                notify: postShareToast,
              }))
            ) {
              throw new Error("The clipboard isn't available.");
            }
          });
          return;
        }
        case 'delete':
          setDeleteError(null);
          setPendingDelete({ row, target });
          return;
      }
    },
    [
      automations,
      onRunPipeline,
      openRow,
      openShareInMarketplace,
      personalOrganizationId,
      pipelines,
      setRowEnabled,
      targets,
      viewRuns,
      withBusy,
    ],
  );

  const runningActivityIds = useMemo(
    () =>
      new Set([
        ...automations.recentRuns
          .filter(automationRunHoldsActivity)
          .map((run) => run.activityId),
        ...(automations.runningActivityId !== null
          ? [automations.runningActivityId]
          : []),
      ]),
    [automations.recentRuns, automations.runningActivityId],
  );
  const removeAutomationRow = useCallback(
    (activity: ScheduledActivity): Promise<void> =>
      automations.remove(activity, automationRowDeleteOptions(activity)),
    [automations],
  );
  const deletePlan =
    pendingDelete?.target.kind === 'automation'
      ? workflowDeletePlan(
          pendingDelete.target.activity,
          automations.activities,
          runningActivityIds,
        )
      : undefined;
  const deleteScheduleCount = deletePlan?.ok ? deletePlan.schedules.length : 1;
  const deleteCallers =
    pendingDelete?.target.kind === 'automation'
      ? workflowCallerCount(
          pendingDelete.target.activity.workflowSchedule?.pipelineId,
          pipelines.pipelines,
        )
      : pendingDelete?.target.kind === 'pipeline'
        ? (pendingDelete.target.pipeline.workflowCallers ?? 0)
        : 0;

  const confirmDelete = useCallback((): void => {
    if (!pendingDelete) return;
    const { target } = pendingDelete;
    setDeleteBusy(true);
    setDeleteError(null);
    void (async (): Promise<void> => {
      try {
        if (target.kind === 'automation') {
          await removeAutomationRow(target.activity);
        } else if (target.kind === 'pipeline') {
          await pipelines.remove(target.pipeline, {
            callerShowsFailure: (): boolean => mounted.current,
          });
        }
        setPendingDelete(null);
      } catch (error) {
        setDeleteError(error instanceof Error ? error.message : String(error));
      } finally {
        setDeleteBusy(false);
      }
    })();
  }, [pipelines, pendingDelete, removeAutomationRow]);

  const deletingRunning =
    pendingDelete?.target.kind === 'automation' &&
    runningActivityIds.has(pendingDelete.target.activity.id);
  const projectPlace = data.projectPlace;
  const listedProjectPipelineIds = useMemo(
    () =>
      pipelines.pipelines
        .filter((pipeline) => pipeline.source === 'project')
        .map((pipeline) => pipeline.id),
    [pipelines.pipelines],
  );
  const projectListSettled =
    !pipelines.loading &&
    !pipelines.projectContextPending &&
    pipelines.error === null;
  const projectScope = useMemo((): WorkflowLibraryProjectScope | null => {
    if (projectPlace.kind === 'no-worktree') return { kind: 'no-worktree' };
    if (projectPlace.kind !== 'worktree') return null;
    return {
      kind: 'worktree',
      projectName: projectPlace.projectName,
      worktreeName: projectPlace.worktreeName,
      hasProjectPipelines:
        !projectListSettled || listedProjectPipelineIds.length > 0,
    };
  }, [listedProjectPipelineIds, projectListSettled, projectPlace]);
  const otherWorktreePipelines = useOtherWorktreeProjectPipelineCount(
    projectPlace,
    projectListSettled ? listedProjectPipelineIds : null,
    pipelines.error !== null,
  );

  const rowBusyKeys = useMemo(() => {
    const keys = new Set(busyKeys);
    if (automations.runningActivityId !== null) {
      keys.add(automationLibraryKey(automations.runningActivityId));
    }
    return keys;
  }, [automations.runningActivityId, busyKeys]);

  return (
    <div
      ref={containerRef}
      className="flex flex-col gap-4 pt-4"
      data-testid="workflows-library"
    >
      {shownFailure?.scope === 'part' && (
        <div data-testid="workflows-library-load-error">
          <ErrorBanner
            errorSource="workflows-library-tab-shown"
            className=""
            error={shownFailure.message}
            onRetry={retryLoad}
            retrying={loadRetry.retrying}
          />
        </div>
      )}
      {pipelines.shareError !== null && (
        <Notice
          errorSource="workflows-library-action-error"
          intent="destructive"
          data-testid="workflows-library-action-error"
        >
          {pipelines.shareError}
        </Notice>
      )}
      {automations.revealNotice}
      <WorkflowsLibraryToolbar
        filters={filters}
        onFiltersChange={setFilters}
        sort={sort}
        onSortChange={setSort}
        counts={counts}
        triggers={triggers}
        projects={projectOptions}
        sharedCountUnknown={data.sharedLoadFailed}
        madeByFilter
        total={rows.length}
        matched={sorted.length}
        selection={selection}
      />
      {projectScope ? (
        <WorkflowsLibraryProjectScopeLine scope={projectScope} />
      ) : null}
      {shownFailure?.scope === 'place' ? (
        <ErrorState
          testId="workflows-library-load-failed"
          retryTestId="workflows-library-retry"
          message={shownFailure.message}
          onRetry={retryLoad}
          retrying={loadRetry.retrying}
        />
      ) : firstLoad ? (
        <DelayedLoadingPlaceholder slowNote="Still loading workflows…">
          <WorkflowsLibraryTableSkeleton compact={compact} />
        </DelayedLoadingPlaceholder>
      ) : sorted.length === 0 ? (
        <div data-workflows-library-selection-keeper="" className="contents">
          <WorkflowsLibraryEmptyState
            filters={filters}
            onClearFilters={clearFilters}
            newWorkflow={newWorkflow}
          />
        </div>
      ) : (
        <WorkflowsLibraryTable
          rows={visibleRows}
          now={now}
          onOpen={openRow}
          onAction={handleAction}
          busyKeys={rowBusyKeys}
          highlightKey={revealedKey}
          compact={compact}
          collapsedGroups={collapsedGroups}
          onCollapsedGroupsChange={setCollapsedGroups}
          showAll={filters.query.trim() !== ''}
          selection={selection}
        />
      )}
      {!firstLoad && (sorted.length > 0 || selection.active) ? (
        <WorkflowsLibrarySelectionToolbar<LibraryBulkAction>
          selection={selection}
          items={bulkItems}
          inline={bulkInline}
        />
      ) : null}
      {!firstLoad && projectPlace.kind === 'worktree' ? (
        <WorkflowsLibraryOtherWorktreesHint
          count={otherWorktreePipelines.count}
          complete={otherWorktreePipelines.complete}
          projectName={projectPlace.projectName}
        />
      ) : null}
      {pendingDelete && (
        <ConfirmDialog
          title={`Delete "${pendingDelete.row.name}"?`}
          message={
            deletePlan?.ok === false
              ? deletePlan.error
              : workflowDeleteMessage({
                  scheduleCount: deleteScheduleCount,
                  running: deletingRunning,
                  callers: deleteCallers,
                  deletesWorkflow:
                    pendingDelete.target.kind === 'automation' &&
                    pendingDelete.target.activity.workflowSchedule !==
                      undefined,
                })
          }
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={deleteBusy}
          confirmDisabled={deletePlan?.ok === false}
          errorMessage={deleteError}
          errorSource="workflow-library-delete"
          destructive
          dataTestId="workflows-library-delete"
          onCancel={(): void => setPendingDelete(null)}
          onConfirm={confirmDelete}
        />
      )}
    </div>
  );
}
