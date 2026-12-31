export interface SidebarBatchUnitLabel {
  readonly singular: string;
  readonly plural: string;
}

export const WORKTREE_BATCH_UNIT: SidebarBatchUnitLabel = {
  singular: 'worktree',
  plural: 'worktrees',
};

export function unitCountLabel(
  unit: SidebarBatchUnitLabel,
  count: number,
): string {
  return `${count} ${count === 1 ? unit.singular : unit.plural}`;
}

export function worktreeCountLabel(count: number): string {
  return unitCountLabel(WORKTREE_BATCH_UNIT, count);
}
