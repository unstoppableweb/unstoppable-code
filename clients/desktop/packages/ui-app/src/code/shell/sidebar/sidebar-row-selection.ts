import {
  useRowSelection,
  type RowSelection,
  type RowSelectionRow,
} from '../../../selection/row-selection';

export type SidebarRowKind = 'worktree' | 'session' | 'work-entry';

export const SIDEBAR_SELECTION_ROW_ATTR = 'data-worktree-selection-row';

export const SIDEBAR_SELECTION_KEEPER_SELECTOR = [
  `[${SIDEBAR_SELECTION_ROW_ATTR}]`,
  '[data-sidebar-selection-keeper]',
  '[data-selection-keeper]',
  '[role="menu"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
].join(', ');

export interface SidebarSelectionRow extends RowSelectionRow<SidebarRowKind> {
  readonly label?: string;
  readonly projectName?: string;
}

export type SidebarSelectionRows = ReadonlyMap<
  string,
  readonly SidebarSelectionRow[]
>;

export interface WorktreeSelectableInputs {
  readonly subject: 'worktree' | 'session';
  readonly worktreeRemoval: false | 'archive' | 'delete' | undefined;
  readonly commandsDisabled: boolean;
  readonly hidden: boolean;
  readonly removalInProgress: boolean;
}

export function isWorktreeSelectable(
  inputs: WorktreeSelectableInputs,
): boolean {
  return (
    inputs.worktreeRemoval !== undefined &&
    inputs.worktreeRemoval !== false &&
    !inputs.commandsDisabled &&
    !inputs.hidden &&
    !inputs.removalInProgress
  );
}

export type SidebarRowSelection = RowSelection<SidebarRowKind>;

export function useSidebarRowSelection(
  rows: SidebarSelectionRows,
  readLiveRows?: () => SidebarSelectionRows,
): SidebarRowSelection {
  return useRowSelection<SidebarRowKind>(rows, readLiveRows);
}
