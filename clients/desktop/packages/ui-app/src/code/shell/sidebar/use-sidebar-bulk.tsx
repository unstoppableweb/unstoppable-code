import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type {
  ArchiveScheduleImpact,
  ArchiveScheduleTarget,
} from '@canopy/protocol/automations';
import {
  ArchiveScheduleWarning,
  SidebarBatchCleanupFailureNotice,
  SidebarBatchRemovalNotice,
  type SidebarBatchRemovalDialogExcludedRow,
  type SidebarBatchRemovalDialogLocalWork,
  type SidebarBatchRemovalDialogRow,
  type SidebarBatchRemovalVerb,
  type SidebarBatchUnitLabel,
  type WorktreeMenuItem,
} from '@canopy/ui-shared/components';
import {
  bulkStateActions,
  deriveSelectionMenuItems,
  rowNeedsStateAction,
  type SidebarBatchActionAvailability,
  type SidebarBulkRowState,
  type SidebarBulkStateAction,
  type SidebarBulkStateActions,
  type SidebarSelectionMenuTestIds,
} from '../sidebar-selection-menu-items';
import {
  isSidebarBatchItemOpen,
  useSidebarBatchRemoval,
  type SidebarBatchItem,
  type SidebarBatchRemovalMode,
  type SidebarBatchRemovalOptions,
  type SidebarBatchRemovalUiState,
  type SidebarBatchTarget,
} from './use-sidebar-batch-removal';
import {
  SIDEBAR_SELECTION_KEEPER_SELECTOR,
  SIDEBAR_SELECTION_ROW_ATTR,
  useSidebarRowSelection,
  type SidebarRowKind,
  type SidebarRowSelection,
  type SidebarSelectionRow,
  type SidebarSelectionRows,
} from './sidebar-row-selection';

const SidebarBatchRemovalDialog = lazy(() =>
  import('@canopy/ui-shared/components/SidebarBatchRemovalDialog').then(
    (module) => ({ default: module.SidebarBatchRemovalDialog }),
  ),
);

function preloadSidebarBatchRemovalDialog(): void {
  void import('@canopy/ui-shared/components/SidebarBatchRemovalDialog');
}

export interface SidebarBulkTarget extends SidebarBatchTarget {
  readonly projectName: string;
  readonly label: string;
}

export interface SidebarBulkBinding<
  T extends SidebarBulkTarget = SidebarBulkTarget,
> {
  readonly kinds: readonly SidebarRowKind[];
  readonly enabled: boolean;
  remove?(target: T, options: SidebarBatchRemovalOptions): Promise<void>;
  targetFor(key: string): T | undefined;
  blockedReasonFor(key: string): string | undefined;
  availabilityFor(keys: readonly string[]): SidebarBatchActionAvailability;
  unitLabelFor(targets: readonly T[]): SidebarBatchUnitLabel;
  copyFor(
    mode: SidebarBatchRemovalMode,
    included: readonly T[],
  ): {
    readonly retentionSummary: string;
    readonly retentionDetail: string;
    readonly warning?: string;
  };
  archiveScheduleTargetFor?(target: T): ArchiveScheduleTarget | undefined;
  localWorkFor?(target: T): SidebarBatchRemovalDialogLocalWork | undefined;
  rowStateFor?(key: string): SidebarBulkRowState | undefined;
  applyStateAction?(
    target: T,
    action: SidebarBulkStateAction,
  ): Promise<void> | void;
  requestRowState?(key: string): void;
  readonly branchChoice: boolean;
  readonly activeKey: string | undefined;
  readonly dialogTestId?: string;
  readonly onStateChange?: (state: SidebarBatchRemovalUiState | null) => void;
}

export type SidebarSelectionSection = 'projects' | 'chats';

export interface SidebarRowSelectionMenu {
  readonly onSelectItem?: () => void;
  readonly multiSelected: boolean;
  readonly toggle: () => void;
  readonly bulk?: {
    readonly count: number;
    readonly availability: SidebarBatchActionAvailability;
    readonly unitLabel: SidebarBatchUnitLabel;
    readonly stateActions: SidebarBulkStateActions;
    readonly onStateAction: (action: SidebarBulkStateAction) => void;
    readonly onBulkRemoval: (mode: SidebarBatchRemovalMode) => void;
    readonly onClear: () => void;
  };
}

export interface SidebarRowMultiSelect {
  readonly selectMode: boolean;
  readonly selectModeFor: (listId: string) => boolean;
  readonly onSelectItem?: (key: string) => void;
  readonly selection: SidebarRowSelection;
  readonly onRowsChange: (rows: SidebarSelectionRows) => void;
  readonly escapeClears: boolean;
  readonly isRemoving: (key: string) => boolean;
  readonly rowMenuFor: (key: string) => SidebarRowSelectionMenu | undefined;
  readonly menuItemsFor: (
    key: string,
    testIds?: SidebarSelectionMenuTestIds,
  ) => { readonly items: WorktreeMenuItem[]; readonly replacesMenu: boolean };
}

export interface SidebarBulk {
  readonly selectionMode: SidebarSelectionSection | undefined;
  readonly selectionCount: number;
  readonly toolbarItems: readonly WorktreeMenuItem[];
  readonly enterSection: (section: SidebarSelectionSection) => void;
  readonly exitSelection: () => void;
  readonly toggleSection: (section: SidebarSelectionSection) => void;
  readonly allInSectionSelected: (section: SidebarSelectionSection) => boolean;
  readonly bindingFor: (listId: string) => SidebarRowMultiSelect;
  readonly isQueuedForRemoval: (key: string) => boolean;
  readonly queuedRemovalFor: (
    key: string,
  ) => SidebarBatchRemovalMode | undefined;
  readonly removeRows: (
    kind: SidebarRowKind,
    keys: readonly string[],
    mode: SidebarBatchRemovalMode,
  ) => void;
  readonly dialog: ReactNode;
  readonly notice: ReactNode;
}

const MIXED_BATCH_UNIT: SidebarBatchUnitLabel = {
  singular: 'item',
  plural: 'items',
};

interface QueuedBulkTarget extends SidebarBulkTarget {
  readonly bindingKind: SidebarRowKind;
  readonly unit: SidebarBatchUnitLabel;
}

type QueuedBulkItem = SidebarBatchItem<QueuedBulkTarget>;

const NO_ROWS: SidebarSelectionRows = new Map();

function sameRows(a: SidebarSelectionRows, b: SidebarSelectionRows): boolean {
  if (a.size !== b.size) return false;
  for (const [listId, rows] of a) {
    const other = b.get(listId);
    if (other?.length !== rows.length) return false;
    for (const [index, row] of rows.entries()) {
      const match = other[index];
      if (
        match?.key !== row.key ||
        match.kind !== row.kind ||
        match.selectable !== row.selectable ||
        match.label !== row.label ||
        match.projectName !== row.projectName
      ) {
        return false;
      }
    }
  }
  return true;
}

function mergeReportedRows(
  rowsByReporter: ReadonlyMap<string, SidebarSelectionRows>,
): SidebarSelectionRows {
  const merged = new Map<string, readonly SidebarSelectionRow[]>();
  for (const reported of rowsByReporter.values()) {
    for (const [listId, listRows] of reported) {
      merged.set(listId, [...(merged.get(listId) ?? []), ...listRows]);
    }
  }
  return merged;
}

export function useSidebarSelectionRows(): {
  readonly rows: SidebarSelectionRows;
  readonly chatsListId?: string;
  readonly enableSelectMode?: boolean;
  readonly reporterFor: (
    listId: string,
  ) => (rows: SidebarSelectionRows) => void;
  readonly readLiveRows: () => SidebarSelectionRows;
} {
  const [rowsByReporter, setRowsByReporter] = useState<
    ReadonlyMap<string, SidebarSelectionRows>
  >(new Map());
  const rows = useMemo(
    (): SidebarSelectionRows => mergeReportedRows(rowsByReporter),
    [rowsByReporter],
  );
  const liveRef = useRef(new Map<string, SidebarSelectionRows>());
  const publishedRef = useRef(new Map<string, SidebarSelectionRows>());
  const reportersRef = useRef(
    new Map<string, (next: SidebarSelectionRows) => void>(),
  );
  const reporterFor = useCallback(
    (reporterId: string): ((next: SidebarSelectionRows) => void) => {
      const existing = reportersRef.current.get(reporterId);
      if (existing !== undefined) return existing;
      const report = (next: SidebarSelectionRows): void => {
        if (next.size === 0) liveRef.current.delete(reporterId);
        else liveRef.current.set(reporterId, next);
        if (sameRows(publishedRef.current.get(reporterId) ?? NO_ROWS, next)) {
          return;
        }
        if (next.size === 0) publishedRef.current.delete(reporterId);
        else publishedRef.current.set(reporterId, next);
        setRowsByReporter((current) => {
          const updated = new Map(current);
          if (next.size === 0) updated.delete(reporterId);
          else updated.set(reporterId, next);
          return updated;
        });
      };
      reportersRef.current.set(reporterId, report);
      return report;
    },
    [],
  );
  const readLiveRows = useCallback(
    (): SidebarSelectionRows => mergeReportedRows(liveRef.current),
    [],
  );
  return useMemo(
    () => ({ rows, reporterFor, readLiveRows }),
    [rows, reporterFor, readLiveRows],
  );
}

function pressesInertSelectionRow(
  target: Element,
  x: number,
  y: number,
): boolean {
  for (const row of target.querySelectorAll(
    `[${SIDEBAR_SELECTION_ROW_ATTR}][inert]`,
  )) {
    const rect = row.getBoundingClientRect();
    if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) {
      return true;
    }
  }
  return false;
}

interface BulkDialogState {
  readonly mode: SidebarBatchRemovalMode;
  readonly phase: 'confirm' | 'results';
  readonly bindingKind: SidebarRowKind;
  readonly unit: SidebarBatchUnitLabel;
  readonly included: readonly SidebarBulkTarget[];
  readonly excluded: readonly SidebarBatchRemovalDialogExcludedRow[];
  readonly retiredBatchId?: string;
}

function archiveScheduleScopes(
  dialog: BulkDialogState,
  binding: SidebarBulkBinding | undefined,
  reader: NonNullable<CanopyClient['archiveScheduleImpact']>,
): ArchiveScheduleTarget[] {
  return dialog.included.flatMap((target) => {
    const scope = binding?.archiveScheduleTargetFor?.(target);
    return scope !== undefined && reader.supports(scope.projectId)
      ? [scope]
      : [];
  });
}

function bindingCovering(
  bindings: readonly SidebarBulkBinding[],
  kind: SidebarRowKind | undefined,
): SidebarBulkBinding | undefined {
  if (kind === undefined) return undefined;
  return bindings.find((binding) => binding.kinds.includes(kind));
}

export function useSidebarBulk(input: {
  readonly rows: SidebarSelectionRows;
  readonly chatsListId?: string;
  readonly enableSelectMode?: boolean;
  readonly reporterFor: (
    listId: string,
  ) => (rows: SidebarSelectionRows) => void;
  readonly readLiveRows?: () => SidebarSelectionRows;
  readonly bindings: readonly SidebarBulkBinding[];
  readonly archiveScheduleImpact?: CanopyClient['archiveScheduleImpact'];
}): SidebarBulk {
  const { rows, reporterFor, bindings, readLiveRows } = input;
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  const canRemove = bindings.some(
    (binding) => binding.enabled && binding.remove !== undefined,
  );
  const batch = useSidebarBatchRemoval<QueuedBulkTarget>({
    canRemove,
    removeFor: (target) => {
      const live = bindingCovering(bindingsRef.current, target.bindingKind);
      if (live?.enabled !== true || live.remove === undefined) return undefined;
      return (row, options): Promise<void> =>
        live.remove?.(row, options) ?? Promise.reject(new Error(''));
    },
    blockedReasonFor: (target) =>
      bindingCovering(
        bindingsRef.current,
        target.bindingKind,
      )?.blockedReasonFor(target.key),
  });

  const queuedKeys = useMemo(
    (): ReadonlySet<string> =>
      batch.running
        ? new Set(
            batch.items
              .filter(isSidebarBatchItemOpen)
              .map((item) => item.target.key),
          )
        : new Set<string>(),
    [batch.running, batch.items],
  );
  const isQueuedForRemoval = useCallback(
    (key: string): boolean => queuedKeys.has(key),
    [queuedKeys],
  );
  const waitingModes = useMemo(
    (): ReadonlyMap<string, SidebarBatchRemovalMode> =>
      new Map(
        batch.running
          ? batch.items
              .filter(
                (item) => item.status === 'pending' && item.dropped !== true,
              )
              .map((item) => [item.target.key, item.mode])
          : [],
      ),
    [batch.running, batch.items],
  );
  const queuedRemovalFor = useCallback(
    (key: string): SidebarBatchRemovalMode | undefined => waitingModes.get(key),
    [waitingModes],
  );

  const enabledKinds = bindings
    .filter((binding) => binding.enabled)
    .flatMap((binding) => binding.kinds)
    .join(' ');
  const selectableRows = useMemo((): SidebarSelectionRows => {
    if (enabledKinds === '') return NO_ROWS;
    const kinds = new Set(enabledKinds.split(' '));
    const filtered = new Map<string, readonly SidebarSelectionRow[]>();
    for (const [listId, listRows] of rows) {
      const kept = listRows
        .filter((row) => kinds.has(row.kind))
        .map((row) =>
          row.selectable && queuedKeys.has(row.key)
            ? { ...row, selectable: false }
            : row,
        );
      if (kept.length > 0) filtered.set(listId, kept);
    }
    return filtered;
  }, [rows, enabledKinds, queuedKeys]);
  const [dialog, setDialog] = useState<BulkDialogState | null>(null);
  const rawSelection = useSidebarRowSelection(selectableRows, readLiveRows);
  const [selectionMode, setSelectionMode] = useState<SidebarSelectionSection>();
  const clearRows = rawSelection.clear;
  const exitSelection = useCallback((): void => {
    setSelectionMode(undefined);
    clearRows();
  }, [clearRows]);
  const selection = useMemo(
    () => ({
      ...rawSelection,
      clear: exitSelection,
      anchor: (listId: string, key: string): void => {
        if (
          selectionMode !== undefined &&
          selectionMode !==
            (listId === input.chatsListId ? 'chats' : 'projects')
        )
          setSelectionMode(undefined);
        rawSelection.anchor(listId, key);
      },
      toggle: (listId: string, key: string): void => {
        if (selectionMode !== undefined)
          setSelectionMode(listId === input.chatsListId ? 'chats' : 'projects');
        rawSelection.toggle(listId, key);
      },
      selectRange: (listId: string, key: string): void => {
        if (selectionMode !== undefined)
          setSelectionMode(listId === input.chatsListId ? 'chats' : 'projects');
        rawSelection.selectRange(listId, key);
      },
    }),
    [rawSelection, exitSelection, selectionMode, input.chatsListId],
  );
  const sectionForList = (listId: string): SidebarSelectionSection =>
    listId === input.chatsListId ? 'chats' : 'projects';
  const enterSection = (section: SidebarSelectionSection): void => {
    rawSelection.clear();
    setSelectionMode(section);
  };
  const enterItem = (listId: string, key: string): void => {
    const owner =
      [...selectableRows].find(([, rows]) =>
        rows.some((row) => row.key === key),
      )?.[0] ?? listId;
    rawSelection.anchor(owner, key);
    rawSelection.replace([key]);
    setSelectionMode(sectionForList(owner));
  };
  useEffect(() => {
    if (selectionMode === undefined || typeof document === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || dialog !== null)
        return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          '[role="menu"], [role="dialog"], [role="alertdialog"]',
        )
      )
        return;
      exitSelection();
    };
    document.addEventListener('keydown', onKeyDown);
    return (): void => document.removeEventListener('keydown', onKeyDown);
  }, [selectionMode, exitSelection, dialog]);
  const sectionRows = (
    section: SidebarSelectionSection,
  ): SidebarSelectionRow[] =>
    [...selectableRows].flatMap(([id, rows]) =>
      sectionForList(id) === section
        ? rows.filter((row) => row.selectable)
        : [],
    );
  const rowsForSectionSelection = (
    section: SidebarSelectionSection,
  ): SidebarSelectionRow[] => {
    const rows = sectionRows(section);
    const kind = selection.kind ?? rows[0]?.kind;
    return rows.filter((row) => row.kind === kind);
  };
  const allInSectionSelected = (section: SidebarSelectionSection): boolean => {
    const rows = rowsForSectionSelection(section);
    return (
      rows.length > 0 && rows.every((row) => selection.isSelected(row.key))
    );
  };
  const toggleSection = (section: SidebarSelectionSection): void => {
    if (allInSectionSelected(section)) rawSelection.clear();
    else
      rawSelection.replace(
        rowsForSectionSelection(section).map((row) => row.key),
      );
  };

  const dialogBindingFor = (
    state: BulkDialogState | null,
  ): SidebarBulkBinding | undefined =>
    state === null
      ? undefined
      : bindingCovering(bindingsRef.current, state.bindingKind);
  const dialogBinding = dialogBindingFor(dialog);
  const selectionBinding = bindingCovering(bindings, selection.kind);

  const preloadDialog = selection.active && selectionBinding?.enabled === true;
  useEffect(() => {
    if (preloadDialog) preloadSidebarBatchRemovalDialog();
  }, [preloadDialog]);

  const orderedSelectedKeys = useMemo((): string[] => {
    const keys: string[] = [];
    for (const listRows of selectableRows.values()) {
      for (const row of listRows) {
        if (selection.isSelected(row.key)) keys.push(row.key);
      }
    }
    return keys;
  }, [selectableRows, selection]);

  const runStateAction = (action: SidebarBulkStateAction): void => {
    const binding = selectionBinding;
    if (binding?.applyStateAction === undefined) return;
    if (batch.running) return;
    const apply = binding.applyStateAction.bind(binding);
    const targets = orderedSelectedKeys.flatMap((key) => {
      const state = binding.rowStateFor?.(key);
      const target = binding.targetFor(key);
      return state !== undefined &&
        target !== undefined &&
        rowNeedsStateAction(state, action)
        ? [target]
        : [];
    });
    void (async (): Promise<void> => {
      for (const target of targets) {
        try {
          await apply(target, action);
        } catch {}
      }
    })();
  };

  const requestKeys =
    selection.count >= 1 && selectionBinding?.requestRowState !== undefined
      ? orderedSelectedKeys.join('\n')
      : '';
  const selectionBindingRef = useRef(selectionBinding);
  selectionBindingRef.current = selectionBinding;
  useEffect(() => {
    if (requestKeys === '') return;
    for (const key of requestKeys.split('\n')) {
      selectionBindingRef.current?.requestRowState?.(key);
    }
  }, [requestKeys]);

  const openBatchFor = (
    binding: SidebarBulkBinding | undefined,
    keys: readonly string[],
    mode: SidebarBatchRemovalMode,
  ): void => {
    const bindingKind = binding?.kinds[0];
    if (binding === undefined || bindingKind === undefined) return;
    if (!binding.enabled || keys.length === 0) return;
    if (batch.stopRequested) return;
    if (!binding.availabilityFor(keys)[mode].enabled) return;
    const included: SidebarBulkTarget[] = [];
    const excluded: SidebarBatchRemovalDialogExcludedRow[] = [];
    const resolved: SidebarBulkTarget[] = [];
    for (const key of keys) {
      const target = binding.targetFor(key);
      if (target === undefined) continue;
      resolved.push(target);
      const reason = binding.blockedReasonFor(key);
      if (reason === undefined) {
        included.push(target);
      } else {
        excluded.push({
          key,
          projectName: target.projectName,
          label: target.label,
          branchName: target.branchName,
          reason,
        });
      }
    }
    setDialog({
      mode,
      phase: 'confirm',
      bindingKind,
      unit: binding.unitLabelFor(resolved),
      included,
      excluded,
    });
  };
  const openBatch = (mode: SidebarBatchRemovalMode): void =>
    openBatchFor(selectionBinding, orderedSelectedKeys, mode);
  const removeRows = (
    kind: SidebarRowKind,
    keys: readonly string[],
    mode: SidebarBatchRemovalMode,
  ): void => {
    preloadSidebarBatchRemovalDialog();
    openBatchFor(bindingCovering(bindingsRef.current, kind), keys, mode);
  };

  const clientImpact = useOptionalCanopyClient()?.archiveScheduleImpact;
  const archiveImpact = input.archiveScheduleImpact ?? clientImpact;
  const [scheduleCheck, setScheduleCheck] = useState<{
    readonly dialog: BulkDialogState;
    readonly reader: NonNullable<CanopyClient['archiveScheduleImpact']>;
    readonly schedules: readonly ArchiveScheduleImpact[] | null;
  } | null>(null);
  useEffect(() => {
    if (dialog === null || dialog.phase !== 'confirm' || !archiveImpact) return;
    const scopes = archiveScheduleScopes(
      dialog,
      bindingCovering(bindingsRef.current, dialog.bindingKind),
      archiveImpact,
    );
    if (scopes.length === 0) return;
    let current = true;
    setScheduleCheck({ dialog, reader: archiveImpact, schedules: null });
    void Promise.allSettled(
      scopes.map((scope) => archiveImpact.list(scope)),
    ).then((results) => {
      const byId = new Map(
        results
          .flatMap((result) =>
            result.status === 'fulfilled' ? result.value : [],
          )
          .map((schedule) => [schedule.scheduleId, schedule]),
      );
      if (current)
        setScheduleCheck({
          dialog,
          reader: archiveImpact,
          schedules: [...byId.values()],
        });
    });
    return (): void => {
      current = false;
    };
  }, [dialog, archiveImpact]);
  const dialogScheduleCheck =
    scheduleCheck !== null &&
    scheduleCheck.dialog === dialog &&
    scheduleCheck.reader === archiveImpact
      ? scheduleCheck
      : null;
  const needsScheduleCheck = useMemo(
    (): boolean =>
      dialog !== null &&
      dialog.phase === 'confirm' &&
      archiveImpact !== undefined &&
      archiveScheduleScopes(
        dialog,
        bindingCovering(bindings, dialog.bindingKind),
        archiveImpact,
      ).length > 0,
    [dialog, archiveImpact, bindings],
  );
  const schedulesPending =
    needsScheduleCheck &&
    (dialogScheduleCheck === null || dialogScheduleCheck.schedules === null);
  const affectedSchedules = dialogScheduleCheck?.schedules ?? [];

  const batchSeqRef = useRef(0);
  const confirm = (deleteBranch?: boolean): void => {
    if (dialog === null || dialog.phase !== 'confirm') return;
    if (schedulesPending) return;
    if (batch.stopRequested) return;
    const binding = dialogBindingFor(dialog);
    if (binding === undefined) return;
    const { mode, included, unit, bindingKind } = dialog;
    if (included.length === 0) return;
    setDialog(null);
    selection.clear();
    batchSeqRef.current += 1;
    void batch.enqueue({
      batchId: `batch-${batchSeqRef.current}`,
      targets: included.map((target): QueuedBulkTarget => ({
        ...target,
        bindingKind,
        unit,
      })),
      options: binding.branchChoice
        ? { mode, deleteBranch: deleteBranch === true }
        : { mode },
      activeKey: binding.activeKey,
      unit,
    });
  };

  const currentItems = useMemo(
    () => batch.items.filter((item) => item.retired !== true),
    [batch.items],
  );
  const retiredBatches = useMemo(() => {
    const byBatch = new Map<string, QueuedBulkItem[]>();
    for (const item of batch.items) {
      if (item.retired !== true) continue;
      byBatch.set(item.batchId, [...(byBatch.get(item.batchId) ?? []), item]);
    }
    return [...byBatch].flatMap(([batchId, items]) => {
      const failed = items.filter((item) => item.status === 'failed');
      const [first] = items;
      if (failed.length === 0 || first === undefined) return [];
      return [
        {
          batchId,
          items,
          verb: first.mode,
          unit: first.target.unit,
          bindingKind: first.target.bindingKind,
          failedLabels: failed.map((item) => item.target.label),
          cleanupRunning: items.filter((item) => item.cleanup === 'running')
            .length,
        },
      ];
    });
  }, [batch.items]);

  const counts = useMemo(() => {
    const latest = new Map<string, QueuedBulkItem>();
    for (const item of currentItems) latest.set(item.target.key, item);
    const latestItems = [...latest.values()];
    const count = (status: QueuedBulkItem['status']): number =>
      latestItems.filter((item) => item.status === status).length;
    const queuedByKind = new Map<SidebarRowKind, number>();
    for (const item of latestItems) {
      if (!isSidebarBatchItemOpen(item)) continue;
      const kind = item.target.bindingKind;
      queuedByKind.set(kind, (queuedByKind.get(kind) ?? 0) + 1);
    }
    const units = new Set(latestItems.map((item) => item.target.unit.plural));
    const [onlyItem] = latestItems;
    return {
      total: latest.size,
      done: count('done'),
      failed: count('failed'),
      skipped: count('skipped'),
      notStarted: count('pending'),
      cleanupRunning: latestItems.filter((item) => item.cleanup === 'running')
        .length,
      lateFailed: latestItems.filter((item) => item.cleanup === 'failed')
        .length,
      queuedByKind,
      queuedByKindKey: JSON.stringify([...queuedByKind]),
      unit:
        units.size === 1 && onlyItem !== undefined
          ? onlyItem.target.unit
          : MIXED_BATCH_UNIT,
      lastKind: currentItems[currentItems.length - 1]?.target.bindingKind,
    };
  }, [currentItems]);
  const verb = useMemo((): SidebarBatchRemovalVerb => {
    const hasArchive = currentItems.some((item) => item.mode === 'archive');
    const hasDelete = currentItems.some((item) => item.mode === 'delete');
    if (hasArchive && hasDelete) return 'remove';
    return hasArchive ? 'archive' : 'delete';
  }, [currentItems]);
  const verbMode: SidebarBatchRemovalMode =
    verb === 'archive' ? 'archive' : 'delete';

  const { reset: resetBatch, running: batchRunning } = batch;
  useEffect(() => {
    if (!batchRunning && counts.total > 0 && counts.done === counts.total) {
      resetBatch();
    }
  }, [batchRunning, counts.total, counts.done, resetBatch]);

  const showResults = (): void => {
    const bindingKind = counts.lastKind;
    if (bindingKind === undefined) return;
    setDialog({
      mode: verbMode,
      phase: 'results',
      bindingKind,
      unit: counts.unit,
      included: [],
      excluded: [],
    });
  };
  const dismissOutcome = (): void => {
    setDialog(null);
    resetBatch();
  };
  const showRetiredResults = (
    retired: (typeof retiredBatches)[number],
  ): void => {
    setDialog({
      mode: retired.verb,
      phase: 'results',
      bindingKind: retired.bindingKind,
      unit: retired.unit,
      included: [],
      excluded: [],
      retiredBatchId: retired.batchId,
    });
  };
  const { dismissRetired } = batch;
  const dismissRetiredOutcome = (batchId: string): void => {
    setDialog((current) =>
      current?.retiredBatchId === batchId ? null : current,
    );
    dismissRetired(batchId);
  };

  const dialogRowsFor = (
    state: BulkDialogState,
    binding: SidebarBulkBinding | undefined,
  ): SidebarBatchRemovalDialogRow[] => {
    if (state.phase === 'results') {
      const resultItems =
        state.retiredBatchId === undefined
          ? currentItems
          : batch.items.filter(
              (item) =>
                item.retired === true && item.batchId === state.retiredBatchId,
            );
      return resultItems.map((item): SidebarBatchRemovalDialogRow => ({
        key: `${item.batchId}:${item.target.key}`,
        targetKey: item.target.key,
        removalMode: item.mode,
        projectName: item.target.projectName,
        label: item.target.label,
        branchName: item.target.branchName,
        status: item.status,
        reason: item.reason,
      }));
    }
    return state.included.map((target): SidebarBatchRemovalDialogRow => {
      const localWork = binding?.localWorkFor?.(target);
      return {
        key: target.key,
        projectName: target.projectName,
        label: target.label,
        branchName: target.branchName,
        ...(localWork !== undefined ? { localWork } : {}),
      };
    });
  };

  const reportedKindsRef = useRef<ReadonlySet<SidebarRowKind>>(new Set());
  const queuedByKindRef = useRef(counts.queuedByKind);
  queuedByKindRef.current = counts.queuedByKind;
  useEffect(() => {
    const next = new Map<SidebarRowKind, SidebarBatchRemovalUiState>();
    if (dialog !== null) {
      next.set(dialog.bindingKind, {
        open: true,
        mode: dialog.mode,
        count:
          dialog.phase === 'confirm' ? dialog.included.length : counts.total,
        phase: dialog.phase,
      });
    }
    if (batchRunning) {
      for (const [kind, count] of queuedByKindRef.current) {
        if (next.has(kind)) continue;
        next.set(kind, {
          open: false,
          mode: verbMode,
          count,
          phase: 'running',
        });
      }
    }
    for (const kind of reportedKindsRef.current) {
      if (!next.has(kind)) {
        bindingCovering(bindingsRef.current, kind)?.onStateChange?.(null);
      }
    }
    for (const [kind, state] of next) {
      bindingCovering(bindingsRef.current, kind)?.onStateChange?.(state);
    }
    reportedKindsRef.current = new Set(next.keys());
  }, [dialog, batchRunning, verbMode, counts.total, counts.queuedByKindKey]);

  const clearSelection = selection.clear;
  const listensOutside =
    (selectionMode !== undefined ||
      (selectionBinding?.enabled === true && selection.active)) &&
    dialog === null;
  useEffect(() => {
    if (!listensOutside || typeof document === 'undefined') return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0) return;
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest(SIDEBAR_SELECTION_KEEPER_SELECTOR) !== null ||
          pressesInertSelectionRow(target, event.clientX, event.clientY))
      ) {
        return;
      }
      clearSelection();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return (): void => {
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [listensOutside, clearSelection]);

  const dialogBindingEnabled = dialogBinding?.enabled === true;
  useEffect(() => {
    if (!dialogBindingEnabled) {
      setDialog((current) => (current?.phase === 'confirm' ? null : current));
    }
  }, [dialogBindingEnabled]);

  const dialogNode =
    dialog !== null && (dialogBindingEnabled || dialog.phase !== 'confirm') ? (
      <Suspense fallback={null}>
        <SidebarBatchRemovalDialog
          mode={dialog.mode}
          phase={dialog.phase}
          rows={dialogRowsFor(dialog, dialogBinding)}
          excluded={dialog.excluded}
          {...(dialog.phase === 'confirm'
            ? (dialogBinding?.copyFor(dialog.mode, dialog.included) ?? {
                retentionSummary: '',
                retentionDetail: '',
              })
            : { retentionSummary: '', retentionDetail: '' })}
          {...(dialog.phase === 'confirm' && affectedSchedules.length > 0
            ? {
                scheduleWarning: (
                  <ArchiveScheduleWarning
                    schedules={affectedSchedules}
                    scope="selection"
                    action={dialog.mode}
                    onOpenWorkflow={
                      archiveImpact?.openWorkflow &&
                      ((schedule: ArchiveScheduleImpact): void => {
                        setDialog(null);
                        archiveImpact.openWorkflow?.(schedule);
                      })
                    }
                  />
                ),
              }
            : {})}
          confirmPending={dialog.phase === 'confirm' && schedulesPending}
          branchChoice={dialogBinding?.branchChoice === true}
          unitLabel={dialog.unit}
          testId={dialogBinding?.dialogTestId}
          onCancel={(): void => setDialog(null)}
          onConfirm={confirm}
          onDone={(): void => {
            const { retiredBatchId } = dialog;
            if (retiredBatchId === undefined) dismissOutcome();
            else dismissRetiredOutcome(retiredBatchId);
          }}
        />
      </Suspense>
    ) : null;

  const currentNotice =
    !batch.running && counts.done === counts.total ? null : (
      <SidebarBatchRemovalNotice
        verb={verb}
        unitLabel={counts.unit}
        running={batch.running}
        stopRequested={batch.stopRequested}
        total={counts.total}
        done={counts.done}
        failed={counts.failed}
        skipped={counts.skipped}
        notStarted={counts.notStarted}
        cleanupRunning={counts.cleanupRunning}
        lateFailed={counts.lateFailed}
        onStop={batch.stop}
        onShowDetails={showResults}
        onDismiss={dismissOutcome}
      />
    );
  const noticeNode =
    currentNotice === null && retiredBatches.length === 0 ? null : (
      <>
        {retiredBatches.map((retired) => (
          <SidebarBatchCleanupFailureNotice
            key={retired.batchId}
            verb={retired.verb}
            unitLabel={retired.unit}
            failedLabels={retired.failedLabels}
            cleanupRunning={retired.cleanupRunning}
            onShowDetails={(): void => showRetiredResults(retired)}
            onDismiss={(): void => dismissRetiredOutcome(retired.batchId)}
          />
        ))}
        {currentNotice}
      </>
    );

  let selectionMenuCache:
    | {
        readonly availability: SidebarBatchActionAvailability;
        readonly unitLabel: SidebarBatchUnitLabel;
        readonly stateActions: SidebarBulkStateActions;
      }
    | undefined;
  const selectionMenuFor = (
    binding: SidebarBulkBinding,
  ): {
    readonly availability: SidebarBatchActionAvailability;
    readonly unitLabel: SidebarBatchUnitLabel;
    readonly stateActions: SidebarBulkStateActions;
  } => {
    selectionMenuCache ??= {
      availability: binding.availabilityFor(orderedSelectedKeys),
      unitLabel: binding.unitLabelFor(
        orderedSelectedKeys.flatMap((key) => {
          const target = binding.targetFor(key);
          return target === undefined ? [] : [target];
        }),
      ),
      stateActions:
        batch.running ||
        binding.rowStateFor === undefined ||
        binding.applyStateAction === undefined
          ? {}
          : bulkStateActions(
              orderedSelectedKeys.map(
                (key) => binding.rowStateFor?.(key) ?? {},
              ),
            ),
    };
    return selectionMenuCache;
  };
  const rowByKey = new Map<string, SidebarSelectionRow>();
  for (const listRows of selectableRows.values()) {
    for (const row of listRows) rowByKey.set(row.key, row);
  }
  const rowMenuFor = (
    listId: string,
    key: string,
  ): SidebarRowSelectionMenu | undefined => {
    const row = rowByKey.get(key);
    if (row === undefined || !row.selectable) return undefined;
    const binding = bindingCovering(bindings, row.kind);
    if (binding?.enabled !== true) return undefined;
    const multiSelected = selection.isSelected(key);
    const toggle = (): void => selection.toggle(listId, key);
    if (
      !multiSelected ||
      selection.count < (selectionMode === undefined ? 2 : 1) ||
      binding !== selectionBinding
    ) {
      return {
        multiSelected,
        toggle,
        onSelectItem: input.enableSelectMode
          ? () => enterItem(listId, key)
          : undefined,
      };
    }
    return {
      multiSelected,
      toggle,
      onSelectItem: input.enableSelectMode
        ? () => enterItem(listId, key)
        : undefined,
      bulk: {
        count: selection.count,
        ...selectionMenuFor(binding),
        onStateAction: runStateAction,
        onBulkRemoval: openBatch,
        onClear: selection.clear,
      },
    };
  };

  const queuedKeysKey = [...queuedKeys].join('\n');
  const rowMenuForRef = useRef(rowMenuFor);
  rowMenuForRef.current = rowMenuFor;
  const cacheDeps: readonly unknown[] = [
    selection,
    selectionMode,
    input.chatsListId,
    input.enableSelectMode,
    selectableRows,
    queuedKeysKey,
    reporterFor,
  ];
  const bindingCacheRef = useRef<{
    readonly deps: readonly unknown[];
    readonly bindings: Map<string, SidebarRowMultiSelect>;
  } | null>(null);
  const cached = bindingCacheRef.current;
  if (
    cached === null ||
    cached.deps.some((dep, index) => !Object.is(dep, cacheDeps[index]))
  ) {
    bindingCacheRef.current = { deps: cacheDeps, bindings: new Map() };
  }
  const bindingCache =
    bindingCacheRef.current?.bindings ??
    new Map<string, SidebarRowMultiSelect>();
  const bindingFor = (listId: string): SidebarRowMultiSelect => {
    const cached = bindingCache.get(listId);
    if (cached !== undefined) return cached;
    const removing = queuedKeys;
    const menuFor = (key: string): SidebarRowSelectionMenu | undefined =>
      rowMenuForRef.current(listId, key);
    const built: SidebarRowMultiSelect = {
      selection,
      selectMode: selectionMode === sectionForList(listId),
      selectModeFor: (id) => selectionMode === sectionForList(id),
      onSelectItem: input.enableSelectMode
        ? (key) => menuFor(key)?.onSelectItem?.()
        : undefined,
      onRowsChange: reporterFor(listId),
      escapeClears: true,
      isRemoving: (key) => removing.has(key),
      rowMenuFor: menuFor,
      menuItemsFor: (key, testIds) => {
        const menu = menuFor(key);
        if (menu === undefined) return { items: [], replacesMenu: false };
        if (menu.bulk !== undefined) {
          return {
            items: deriveSelectionMenuItems({
              availability: menu.bulk.availability,
              onBulkRemoval: menu.bulk.onBulkRemoval,
              stateActions: menu.bulk.stateActions,
              onStateAction: menu.bulk.onStateAction,
              testIds,
            }),
            replacesMenu: true,
          };
        }
        return {
          items: [],
          replacesMenu: false,
        };
      },
    };
    bindingCache.set(listId, built);
    return built;
  };

  return {
    selectionMode,
    selectionCount: selection.count,
    toolbarItems:
      selectionBinding === undefined
        ? []
        : deriveSelectionMenuItems({
            ...selectionMenuFor(selectionBinding),
            onStateAction: runStateAction,
            onBulkRemoval: openBatch,
          }),
    enterSection,
    exitSelection,
    toggleSection,
    allInSectionSelected,
    bindingFor,
    isQueuedForRemoval,
    queuedRemovalFor,
    removeRows,
    dialog: dialogNode,
    notice: noticeNode,
  };
}
