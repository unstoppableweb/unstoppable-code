'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  SelectionToolbar,
  type ActionMenuItem,
  type SelectionToolbarInlineAction,
} from '@canopy/ui-shared/components';
import {
  useRowSelection,
  type RowSelectionRow,
} from '../selection/row-selection';
import {
  describeUnselectableLibraryRow,
  type WorkflowLibraryRow,
} from './workflow-library-model';

const LIBRARY_LIST = 'workflows-library';
const HIDDEN_LIST = 'workflows-library-hidden';
type LibraryRowKind = 'workflow';
const LIBRARY_ROW_KIND: LibraryRowKind = 'workflow';

const KEEPER_ATTR = 'data-workflows-library-selection-keeper';

const KEEPER_SELECTOR = [
  `[${KEEPER_ATTR}]`,
  '[data-selection-keeper]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
].join(', ');

export interface WorkflowsLibrarySelection {
  readonly mode: boolean;
  readonly active: boolean;
  readonly count: number;
  readonly isSelected: (key: string) => boolean;
  readonly isSelectable: (row: WorkflowLibraryRow) => boolean;
  readonly unselectableReason: (row: WorkflowLibraryRow) => string | undefined;
  readonly allSelected: boolean;
  readonly selectedRows: readonly WorkflowLibraryRow[];
  readonly enter: () => void;
  readonly enterWith: (key: string) => void;
  readonly exit: () => void;
  readonly toggleAll: () => void;
  readonly toggle: (key: string) => void;
  readonly selectRange: (key: string) => void;
  readonly anchor: (key: string) => void;
  readonly replace: (keys: readonly string[]) => void;
  readonly reportRows: (rows: readonly WorkflowLibraryRow[]) => void;
}

export interface UseWorkflowsLibrarySelectionInput {
  readonly rows: readonly WorkflowLibraryRow[];
  readonly isSelectable: (row: WorkflowLibraryRow) => boolean;
  readonly hostUnselectableReason?: (
    row: WorkflowLibraryRow,
  ) => string | undefined;
}

function sameRendered(
  a: readonly WorkflowLibraryRow[],
  b: readonly WorkflowLibraryRow[],
): boolean {
  return a.length === b.length && a.every((row, index) => row === b[index]);
}

export function useWorkflowsLibrarySelection({
  rows,
  isSelectable,
  hostUnselectableReason,
}: UseWorkflowsLibrarySelectionInput): WorkflowsLibrarySelection {
  const [mode, setMode] = useState(false);
  const [rendered, setRendered] = useState<readonly WorkflowLibraryRow[]>([]);
  const hidden = useMemo(() => {
    const shown = new Set(rendered.map((row) => row.key));
    return rows.filter((row) => !shown.has(row.key));
  }, [rendered, rows]);
  const selectionRows = useMemo(() => {
    const toSelectionRow = (
      row: WorkflowLibraryRow,
    ): RowSelectionRow<LibraryRowKind> => ({
      key: row.key,
      kind: LIBRARY_ROW_KIND,
      selectable: isSelectable(row),
    });
    return new Map([
      [LIBRARY_LIST, rendered.map(toSelectionRow)],
      [HIDDEN_LIST, hidden.map(toSelectionRow)],
    ]);
  }, [hidden, isSelectable, rendered]);
  const selection = useRowSelection<LibraryRowKind>(selectionRows);
  const { clear, replace: replaceKeys } = selection;

  const exit = useCallback((): void => {
    setMode(false);
    clear();
  }, [clear]);
  const active = mode || selection.active;

  useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          '[role="menu"], [role="dialog"], [role="alertdialog"]',
        )
      )
        return;
      exit();
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (
        event.target instanceof Element &&
        event.target.closest(KEEPER_SELECTOR)
      )
        return;
      exit();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return (): void => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [active, exit]);

  const selectableRendered = useMemo(
    () => rendered.filter(isSelectable),
    [isSelectable, rendered],
  );
  const allSelected =
    selectableRendered.length > 0 &&
    selectableRendered.every((row) => selection.isSelected(row.key));
  const selectedRows = useMemo(() => {
    const byKey = new Map(rows.map((row) => [row.key, row]));
    return [...rendered, ...hidden].flatMap((listed) => {
      const latest = byKey.get(listed.key);
      return latest !== undefined && selection.keys.has(listed.key)
        ? [latest]
        : [];
    });
  }, [hidden, rendered, rows, selection.keys]);

  const unselectableReason = useCallback(
    (row: WorkflowLibraryRow): string | undefined =>
      isSelectable(row)
        ? undefined
        : (hostUnselectableReason?.(row) ??
          describeUnselectableLibraryRow(row)),
    [hostUnselectableReason, isSelectable],
  );

  const reportRows = useCallback((next: readonly WorkflowLibraryRow[]) => {
    setRendered((current) => (sameRendered(current, next) ? current : next));
  }, []);

  return useMemo(
    () => ({
      mode,
      active,
      count: selection.count,
      isSelected: selection.isSelected,
      isSelectable,
      unselectableReason,
      allSelected,
      selectedRows,
      enter: (): void => {
        clear();
        setMode(true);
      },
      enterWith: (key: string): void => {
        selection.anchor(LIBRARY_LIST, key);
        replaceKeys([key]);
        setMode(true);
      },
      exit,
      toggleAll: (): void => {
        if (allSelected)
          replaceKeys(
            [...selection.keys].filter(
              (key) => !selectableRendered.some((row) => row.key === key),
            ),
          );
        else selection.selectAllInList(LIBRARY_LIST);
      },
      toggle: (key: string): void => selection.toggle(LIBRARY_LIST, key),
      selectRange: (key: string): void =>
        selection.selectRange(LIBRARY_LIST, key),
      anchor: (key: string): void => selection.anchor(LIBRARY_LIST, key),
      replace: replaceKeys,
      reportRows,
    }),
    [
      active,
      allSelected,
      clear,
      exit,
      isSelectable,
      mode,
      replaceKeys,
      reportRows,
      selectableRendered,
      selectedRows,
      selection,
      unselectableReason,
    ],
  );
}

export interface WorkflowsLibrarySelectionToolbarProps<K extends string> {
  readonly selection: WorkflowsLibrarySelection;
  readonly items: readonly ActionMenuItem<K>[];
  readonly inline?: readonly SelectionToolbarInlineAction<K>[];
}

export function WorkflowsLibrarySelectionToolbar<K extends string>({
  selection,
  items,
  inline,
}: WorkflowsLibrarySelectionToolbarProps<K>): JSX.Element {
  return (
    <div
      className="pointer-events-none sticky bottom-4 flex justify-center"
      data-testid="workflows-library-selection-toolbar"
    >
      <div className="pointer-events-auto w-80 max-w-full">
        <SelectionToolbar<K>
          count={selection.count}
          items={items}
          inline={inline}
          onCancel={selection.exit}
        />
      </div>
    </div>
  );
}
