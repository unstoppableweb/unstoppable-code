'use client';

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { Button, ControlButton } from '@canopy/ui-shared/components';
import {
  OutlineIndent,
  OutlineRowToggle,
  OutlineRowToggleSpacer,
  OutlineTaskCell,
  outlineColumnSet,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableBody,
  DataTableRow,
  DataTableCell,
} from '@canopy/ui-shared/primitives';
import { WarningIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  AddFirstStepButton,
  ConditionLine,
  EmptyState,
  WorkflowDesignerNotice,
  type WorkflowDesignerProps,
  type WorkflowDesignerNode,
  type WorkflowDesignerSelection,
  type WorkflowDesignerTriggerCard,
} from './WorkflowDesigner';
import type { WorkflowDesignerCardLines } from './step-card-lines';
import type { WorkflowStepChoice } from './step-catalog';
import {
  designerOutlineRows,
  designerOutlineTrail,
  type DesignerFocusRequest,
  type DesignerOutlineRow,
} from './designer-outline';

export const OUTLINE_ROW_BATCH = 150;

function nextMountedRows(
  visible: readonly DesignerOutlineRow[],
  mounted: ReadonlySet<string>,
): ReadonlySet<string> {
  const next = new Set<string>();
  let added = 0;
  for (const row of visible) {
    if (mounted.has(row.stateKey)) next.add(row.stateKey);
    else if (added < OUTLINE_ROW_BATCH) {
      next.add(row.stateKey);
      added += 1;
    }
  }
  return next;
}

export type WorkflowDesignerOutlineColumns = 'full' | 'compact' | 'minimal';

const COLUMN_RANK: Readonly<Record<WorkflowDesignerOutlineColumns, number>> = {
  minimal: 0,
  compact: 1,
  full: 2,
};

/**
 * The columns the outline can show at its own width, never more than the
 * host asked for: Step always keeps room for a readable name. An unmeasured
 * outline (0px, as in tests) shows what the host asked for.
 */
export function fitDesignerOutlineColumns(
  requested: WorkflowDesignerOutlineColumns,
  width: number,
): WorkflowDesignerOutlineColumns {
  if (width <= 0) return requested;
  const fits = outlineColumnSet<WorkflowDesignerOutlineColumns>(
    width,
    [
      { minWidth: 640, columns: 'full' },
      { minWidth: 440, columns: 'compact' },
    ],
    'minimal',
  );
  return COLUMN_RANK[fits] < COLUMN_RANK[requested] ? fits : requested;
}
export interface WorkflowDesignerOutlineProps {
  readonly stack: { readonly nodes: readonly WorkflowDesignerNode[] };
  readonly selection: WorkflowDesignerSelection;
  readonly columns: WorkflowDesignerOutlineColumns;
  readonly focusRequest?: DesignerFocusRequest | null;
  readonly trigger?: WorkflowDesignerTriggerCard;
  readonly cardLines?: ReadonlyMap<string, WorkflowDesignerCardLines>;
  readonly editableKeys?: ReadonlySet<string>;
  readonly onSelectStep?: (jobId: string, stepIndex: number) => void;
  readonly onSelectJob?: (jobId: string) => void;
  readonly onClearSelection?: () => void;
  readonly onEditInYaml?: () => void;
  readonly onAddFirstStep?: (choice: WorkflowStepChoice) => void;
  /** Why the host refused the last edit, shown above the outline as in Tree. */
  readonly notice?: WorkflowDesignerProps['notice'];
  readonly dataTestId?: string;
  /**
   * Collapsed groups by row `stateKey`, when the host keeps them, so the
   * List and the drill-in rail share them across placements.
   */
  readonly collapsed?: ReadonlySet<string>;
  readonly onCollapsedChange?: (collapsed: ReadonlySet<string>) => void;
}

/** Action cards retain their own activation path, just as on the canvas. */
function actionCards(
  nodes: readonly WorkflowDesignerNode[],
  out = new Map<string, Extract<WorkflowDesignerNode, { kind: 'action' }>>(),
): typeof out {
  for (const node of nodes) {
    if (node.kind === 'action') out.set(node.key, node);
    else if (node.kind === 'parallel')
      for (const column of node.columns) actionCards(column.nodes, out);
    else if (node.kind === 'paths')
      for (const path of node.paths) actionCards(path.nodes, out);
  }
  return out;
}

const OutlineEntry = memo(function OutlineEntry({
  row,
  columns,
  prefix,
  collapsed,
  selected,
  hiddenWarning,
  activation,
  toggle,
  onEditInYaml,
  register,
}: {
  readonly row: DesignerOutlineRow;
  readonly columns: WorkflowDesignerOutlineColumns;
  readonly prefix: string;
  readonly collapsed: boolean;
  readonly selected: boolean;
  /** Its own warning, then the hidden-step notice when collapsed. */
  readonly hiddenWarning: boolean;
  readonly activation: (row: DesignerOutlineRow) => (() => void) | undefined;
  readonly toggle: (row: DesignerOutlineRow) => void;
  readonly onEditInYaml: (() => void) | undefined;
  readonly register: (id: string, element: HTMLButtonElement | null) => void;
}): JSX.Element {
  const titleId = useId();
  const activate = activation(row);
  const warnings = [
    ...(row.warning !== undefined ? [row.warning] : []),
    ...(hiddenWarning ? ['A hidden step needs attention.'] : []),
  ];
  const registerControl = useCallback(
    (element: HTMLButtonElement | null): void => register(row.id, element),
    [register, row.id],
  );
  return (
    <DataTableRow
      data-testid={`${prefix}-row-${row.id}`}
      selected={selected}
      onActivate={activate}
    >
      <OutlineTaskCell>
        <OutlineIndent
          depth={row.depth}
          absoluteDepth={row.depth}
          cappedLabel={(depth) => `Level ${String(depth)}`}
        />
        {row.hasChildren ? (
          <OutlineRowToggle
            open={!collapsed}
            label={collapsed ? 'Expand' : 'Collapse'}
            titleId={titleId}
            dataTestId={`${prefix}-toggle-${row.id}`}
            onToggle={() => toggle(row)}
          />
        ) : (
          <OutlineRowToggleSpacer />
        )}
        {row.number !== null ? (
          <span className="shrink-0 tabular-nums fg-tertiary">
            {row.number}.
          </span>
        ) : null}
        <ControlButton
          ref={registerControl}
          presentation="table-row-press"
          disabled={activate === undefined}
          aria-pressed={selected}
          data-outline-select=""
          data-testid={`${prefix}-select-${row.id}`}
          onClick={activate}
        >
          <span id={titleId} className={`font-medium ${REPLAY_BLOCK_CLASS}`}>
            {row.label}
          </span>
        </ControlButton>
      </OutlineTaskCell>
      {columns !== 'minimal' ? (
        <DataTableCell overflow="truncate">
          <span className={REPLAY_BLOCK_CLASS}>{row.typeLabel}</span>
        </DataTableCell>
      ) : null}
      {columns === 'full' ? (
        <DataTableCell overflow="truncate">
          {/* A group's reason shows whole in Status instead. */}
          {row.unsupportedReason === undefined ? (
            <span
              className={`${REPLAY_BLOCK_CLASS}${row.detail?.mono ? ' font-mono' : ''}`}
            >
              {row.detail?.text}
            </span>
          ) : null}
        </DataTableCell>
      ) : null}
      <DataTableCell overflow="wrap">
        {row.after !== undefined ? (
          // Whole, wrapping, as on Tree: a read-only row opens nothing else.
          <span
            className={`block break-words text-xs fg-tertiary ${REPLAY_BLOCK_CLASS}`}
            data-testid={`${prefix}-after-${row.id}`}
          >
            After {row.after.join(', ')}
          </span>
        ) : null}
        {row.conditions?.map((condition, index) => (
          <span
            key={index}
            className="block"
            data-testid={`${prefix}-condition-${row.id}`}
          >
            <ConditionLine text={condition} wrap />
          </span>
        ))}
        {row.entryNote !== undefined ? (
          <span
            className="block text-xs fg-tertiary"
            data-testid={`${prefix}-entry-${row.id}`}
          >
            {row.entryNote}
          </span>
        ) : null}
        {/* A group's reason has its own wrapping line at every width: a
            group opens no panel to show the rest, and a rolled-up warning
            can't hide it. */}
        {row.unsupportedReason !== undefined &&
        row.detail !== undefined &&
        !warnings.includes(row.detail.text) ? (
          <span
            className="block text-xs fg-tertiary"
            data-testid={`${prefix}-reason-${row.id}`}
          >
            {row.detail.text}
          </span>
        ) : null}
        {row.notes?.map((note) => (
          <span key={note} className="block text-xs fg-tertiary">
            {note}
          </span>
        ))}
        {warnings.map((warning) => (
          <span key={warning} className="flex min-w-0 items-center gap-1">
            <WarningIcon size="sm" aria-hidden="true" />
            <span className={REPLAY_BLOCK_CLASS}>{warning}</span>
          </span>
        ))}
        <span className="inline-flex min-w-0 items-center gap-1">
          {row.kind === 'unsupported' &&
          row.warning !== undefined &&
          onEditInYaml ? (
            <Button
              variant="secondary"
              size="compact"
              data-testid={`${prefix}-edit-in-yaml-${row.id}`}
              onClick={onEditInYaml}
            >
              Edit in YAML
            </Button>
          ) : null}
        </span>
      </DataTableCell>
    </DataTableRow>
  );
});

/** Shared read-and-select view of exactly the stack the canvas draws. */
export function WorkflowDesignerOutline(
  props: WorkflowDesignerOutlineProps,
): JSX.Element {
  const {
    stack,
    trigger,
    cardLines,
    selection,
    focusRequest,
    columns: requestedColumns,
    editableKeys,
    onSelectStep,
    onSelectJob,
    onClearSelection,
    onEditInYaml,
    onAddFirstStep,
    notice,
    collapsed: hostCollapsed,
    onCollapsedChange,
    dataTestId = 'workflow-designer-outline',
  } = props;
  const rows = useMemo(
    () => designerOutlineRows(stack, { trigger, cardLines }),
    [stack, trigger, cardLines],
  );
  const actions = useMemo(() => actionCards(stack.nodes), [stack.nodes]);
  const [ownCollapsed, setOwnCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const collapsed =
    hostCollapsed !== undefined && onCollapsedChange
      ? hostCollapsed
      : ownCollapsed;
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const setCollapsed = useCallback(
    (update: (current: ReadonlySet<string>) => ReadonlySet<string>): void => {
      if (hostCollapsed === undefined || !onCollapsedChange) {
        setOwnCollapsed(update);
        return;
      }
      const next = update(collapsedRef.current);
      if (next !== collapsedRef.current) onCollapsedChange(next);
    },
    [hostCollapsed, onCollapsedChange],
  );
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = frameRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next !== undefined) setWidth(Math.round(next));
    });
    observer.observe(element);
    return (): void => observer.disconnect();
  }, []);
  const columns = fitDesignerOutlineColumns(requestedColumns, width);
  const controls = useRef(new Map<string, HTMLButtonElement>());
  const selectedKey =
    selection.type === 'step'
      ? `step:${selection.jobId}:${String(selection.stepIndex)}`
      : selection.type === 'job'
        ? `job:${selection.jobId}`
        : null;
  const selectedId = trigger?.selected
    ? 'trigger'
    : (rows.find(
        (row) =>
          (selectedKey !== null && row.cardKey === selectedKey) ||
          (row.kind === 'action' &&
            row.cardKey !== null &&
            actions.get(row.cardKey)?.selected),
      )?.id ?? null);
  const parents = useMemo(
    () => new Map(rows.map((row) => [row.id, row.parentId])),
    [rows],
  );
  // A job with steps has no row of its own: its settings return focus to its
  // first step, as on the canvas. That row isn't shown as selected.
  const focusId =
    selectedId ??
    (selection.type === 'job'
      ? (rows.find((row) => row.cardKey === `step:${selection.jobId}:0`)?.id ??
        null)
      : null);
  // Expand only on a new selection, so a later manual collapse stays closed.
  const selectedTarget =
    rows.find((row) => row.id === selectedId)?.stateKey ?? null;
  const previousTarget = useRef<string | null>(null);
  useEffect(() => {
    if (previousTarget.current === selectedTarget) return;
    previousTarget.current = selectedTarget;
    const row = rows.find((entry) => entry.stateKey === selectedTarget);
    if (!row?.cardKey) return;
    const ancestors = designerOutlineTrail(rows, row.cardKey);
    setCollapsed((current) => {
      if (!ancestors.some((ancestor) => current.has(ancestor.stateKey)))
        return current;
      const next = new Set(current);
      for (const ancestor of ancestors) next.delete(ancestor.stateKey);
      return next;
    });
  }, [selectedTarget, rows, setCollapsed]);
  // Rows with a warning somewhere below them, apart from their own: reverse
  // propagation visits each parent edge once, including hidden subtrees.
  const warnedBelow = useMemo(() => {
    const result = new Set<string>();
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      if (!row || row.parentId === null) continue;
      if (row.warning !== undefined || result.has(row.id))
        result.add(row.parentId);
    }
    return result;
  }, [rows]);
  const visibleRows = useMemo(() => {
    let hiddenBelow: number | null = null;
    return rows.filter((row) => {
      if (hiddenBelow !== null && row.depth > hiddenBelow) return false;
      hiddenBelow = collapsed.has(row.stateKey) ? row.depth : null;
      return true;
    });
  }, [rows, collapsed]);
  // Keep identities, not a prefix: expanding a middle group inserts rows.
  const [mounts, setMounts] = useState(() => ({
    visible: visibleRows,
    keys: nextMountedRows(visibleRows, new Set<string>()),
  }));
  let mountedKeys = mounts.keys;
  if (mounts.visible !== visibleRows) {
    mountedKeys = nextMountedRows(visibleRows, mounts.keys);
    setMounts({ visible: visibleRows, keys: mountedKeys });
  }
  useEffect(() => {
    if (visibleRows.every((row) => mountedKeys.has(row.stateKey)))
      return undefined;
    const advance = (): void => {
      setMounts((current) => ({
        visible: current.visible,
        keys: nextMountedRows(current.visible, current.keys),
      }));
    };
    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(advance);
      return (): void => cancelAnimationFrame(frame);
    }
    const timer = setTimeout(advance, 0);
    return (): void => clearTimeout(timer);
  }, [visibleRows, mountedKeys]);
  const activation = useCallback(
    (row: DesignerOutlineRow): (() => void) | undefined => {
      const target = row.target;
      if (!target) return undefined;
      if (target.type === 'trigger') return trigger?.onSelect;
      if (target.type === 'action')
        return row.cardKey === null
          ? undefined
          : actions.get(row.cardKey)?.onSelect;
      if (
        editableKeys &&
        (row.cardKey === null || !editableKeys.has(row.cardKey))
      )
        return undefined;
      if (target.type === 'step' && onSelectStep)
        return () => onSelectStep(target.jobId, target.stepIndex);
      if (target.type === 'job' && onSelectJob)
        return () => onSelectJob(target.jobId);
      return undefined;
    },
    [trigger, actions, editableKeys, onSelectStep, onSelectJob],
  );
  const register = useCallback(
    (id: string, element: HTMLButtonElement | null): void => {
      if (element) controls.current.set(id, element);
      else controls.current.delete(id);
    },
    [],
  );
  const toggle = useCallback(
    (row: DesignerOutlineRow): void => {
      setCollapsed((current) => {
        const next = new Set(current);
        if (next.has(row.stateKey)) next.delete(row.stateKey);
        else next.add(row.stateKey);
        return next;
      });
    },
    [setCollapsed],
  );
  const rowStop = useCallback(
    (row: DesignerOutlineRow): HTMLElement | null => {
      const control = controls.current.get(row.id);
      return control && !control.disabled
        ? control
        : (frameRef.current?.querySelector<HTMLElement>(
            `[data-testid="${dataTestId}-toggle-${row.id}"]`,
          ) ?? null);
    },
    [dataTestId],
  );
  // A row to focus once its batch mounts, and where focus was when it was
  // queued: if the person moves focus meanwhile, the queued target is dropped.
  const pendingFocus = useRef<{
    readonly key: string;
    readonly from: Element | null;
  } | null>(null);
  const focusRow = useCallback(
    (row: DesignerOutlineRow | undefined): void => {
      pendingFocus.current = null;
      if (!row) {
        frameRef.current?.focus();
        return;
      }
      const stop = rowStop(row);
      if (stop) {
        stop.focus();
        return;
      }
      // Mount the target now, out of batch order, and focus it in that
      // commit's layout effect, so a key press can't land in between.
      pendingFocus.current = {
        key: row.stateKey,
        from: document.activeElement,
      };
      setMounts((current) =>
        current.keys.has(row.stateKey)
          ? current
          : {
              visible: current.visible,
              keys: new Set([...current.keys, row.stateKey]),
            },
      );
    },
    [rowStop],
  );
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (pending === null) return;
    const active = document.activeElement;
    const moved =
      active !== pending.from &&
      active !== null &&
      active !== document.body &&
      active.isConnected;
    if (moved) {
      pendingFocus.current = null;
      return;
    }
    const row = visibleRows.find((entry) => entry.stateKey === pending.key);
    if (!row) {
      pendingFocus.current = null;
      return;
    }
    const stop = rowStop(row);
    if (!stop) return;
    pendingFocus.current = null;
    stop.focus();
  }, [visibleRows, mountedKeys, rowStop]);
  const previousSelection = useRef(focusId);
  useEffect(() => {
    const active = document.activeElement;
    const lost =
      active === null ||
      active === document.body ||
      !active.isConnected ||
      active.matches(':disabled');
    if (focusId === null && previousSelection.current !== null && lost) {
      // Hidden selections return to the nearest visible ancestor's toggle.
      let id: string | null | undefined = previousSelection.current;
      let row: DesignerOutlineRow | undefined;
      while (id !== null && id !== undefined && !row) {
        row = visibleRows.find(
          (entry) =>
            entry.id === id &&
            (activation(entry) !== undefined || entry.hasChildren),
        );
        id = parents.get(id);
      }
      focusRow(row);
    }
    previousSelection.current = focusId;
  }, [focusId, parents, visibleRows, activation, focusRow]);
  const previousRequest = useRef<DesignerFocusRequest | null | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    if (previousRequest.current === focusRequest) return;
    previousRequest.current = focusRequest;
    // The host clearing its one-shot request keeps a target still queued.
    if (!focusRequest) return;
    // Resolve against the projection, not the partially mounted controls.
    let target = visibleRows.find(
      (row) =>
        row.cardKey === focusRequest.key && activation(row) !== undefined,
    );
    if (!target && focusRequest.jobId !== undefined) {
      const jobId = focusRequest.jobId;
      target = visibleRows.find(
        (row) =>
          row.kind === 'group-job' &&
          row.cardKey === `job:${jobId}` &&
          activation(row) !== undefined,
      );
      if (!target) {
        target = visibleRows
          .filter(
            (row) =>
              row.target?.type === 'step' &&
              row.target.jobId === jobId &&
              activation(row) !== undefined,
          )
          .sort(
            (a, b) =>
              (a.target?.type === 'step' ? a.target.stepIndex : 0) -
              (b.target?.type === 'step' ? b.target.stepIndex : 0),
          )[0];
      }
    }
    focusRow(target);
  }, [focusRequest, visibleRows, activation, focusRow]);

  function setRowCollapsed(row: DesignerOutlineRow, close: boolean): void {
    setCollapsed((current) => {
      const next = new Set(current);
      if (close) next.add(row.stateKey);
      else next.delete(row.stateKey);
      return next;
    });
  }

  return (
    <div
      ref={frameRef}
      // Focusable only by script, for focus that has nowhere else to go.
      tabIndex={-1}
      data-testid={dataTestId}
      onKeyDown={(event) => {
        // Portaled menus and nested editors must own their keys.
        const target = event.target;
        if (
          !(target instanceof HTMLElement) ||
          !event.currentTarget.contains(target)
        )
          return;
        // A row, its select control, its collapse toggle (which keeps focus
        // after collapsing the selected step's parent) or its Edit in YAML.
        if (
          !target.matches(
            `tr, [data-outline-select], [data-testid^="${dataTestId}-toggle-"], [data-testid^="${dataTestId}-edit-in-yaml-"]`,
          )
        )
          return;
        if (event.defaultPrevented) return;
        if (
          event.key.startsWith('Arrow') ||
          event.key === 'Home' ||
          event.key === 'End'
        ) {
          const rowElement = target.closest('tr');
          const row = visibleRows.find(
            (entry) =>
              rowElement?.dataset['testid'] === `${dataTestId}-row-${entry.id}`,
          );
          if (!row) return;
          let next: DesignerOutlineRow | undefined;
          if (
            event.key === 'ArrowUp' ||
            event.key === 'ArrowDown' ||
            event.key === 'Home' ||
            event.key === 'End'
          ) {
            const stops = visibleRows.filter(
              (entry) => activation(entry) !== undefined || entry.hasChildren,
            );
            const current = stops.findIndex((entry) => entry.id === row.id);
            if (current < 0) return;
            next =
              event.key === 'Home'
                ? stops[0]
                : event.key === 'End'
                  ? stops[stops.length - 1]
                  : stops[current + (event.key === 'ArrowDown' ? 1 : -1)];
          } else if (event.key === 'ArrowLeft') {
            if (row.hasChildren && !collapsed.has(row.stateKey))
              setRowCollapsed(row, true);
            else {
              const parent = visibleRows.find(
                (entry) => entry.id === row.parentId,
              );
              if (parent) next = parent;
            }
          } else if (event.key === 'ArrowRight') {
            if (row.hasChildren && collapsed.has(row.stateKey))
              setRowCollapsed(row, false);
            else {
              const child = visibleRows.find(
                (entry) =>
                  entry.parentId === row.id &&
                  (activation(entry) !== undefined || entry.hasChildren),
              );
              if (child) next = child;
            }
          } else return;
          event.preventDefault();
          event.stopPropagation();
          if (next) focusRow(next);
          return;
        }
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (trigger?.selected) trigger.onDismiss();
        else onClearSelection?.();
      }}
    >
      {notice ? (
        <div className="pb-3">
          <WorkflowDesignerNotice notice={notice} />
        </div>
      ) : null}
      {rows.length > 0 ? (
        <DataTableFrame caption="Workflow steps" layout="fixed">
          <DataTableHead>
            <DataTableHeaderCell>Step</DataTableHeaderCell>
            {columns !== 'minimal' ? (
              <DataTableHeaderCell width="9rem">Type</DataTableHeaderCell>
            ) : null}
            {columns === 'full' ? (
              <DataTableHeaderCell width="28%">Details</DataTableHeaderCell>
            ) : null}
            <DataTableHeaderCell width="9rem">Status</DataTableHeaderCell>
          </DataTableHead>
          <DataTableBody>
            {visibleRows
              .filter((row) => mountedKeys.has(row.stateKey))
              .map((row) => (
                <OutlineEntry
                  // The stack node's key, as the canvas keys its cards, so an
                  // edit elsewhere that renumbers rows doesn't hand this row's
                  // button (and its focus) to another step.
                  key={row.stateKey}
                  row={row}
                  columns={columns}
                  prefix={dataTestId}
                  collapsed={collapsed.has(row.stateKey)}
                  selected={
                    selectedId === row.id ||
                    (selectedKey !== null && row.cardKey === selectedKey)
                  }
                  hiddenWarning={
                    collapsed.has(row.stateKey) && warnedBelow.has(row.id)
                  }
                  activation={activation}
                  onEditInYaml={onEditInYaml}
                  register={register}
                  toggle={toggle}
                />
              ))}
          </DataTableBody>
        </DataTableFrame>
      ) : null}
      {stack.nodes.length === 0 ? (
        <EmptyState
          title="No steps yet"
          subtitle={
            onAddFirstStep
              ? 'Add the first step to start the workflow.'
              : 'Add a job in YAML or with the assistant to start.'
          }
          action={
            onAddFirstStep ? (
              <AddFirstStepButton
                onChoose={onAddFirstStep}
                dataTestId={`${dataTestId}-add-first`}
              />
            ) : undefined
          }
        />
      ) : null}
    </div>
  );
}
