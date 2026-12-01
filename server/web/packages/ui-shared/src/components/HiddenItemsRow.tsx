import type { JSX } from 'react';
import {
  WorkspaceSectionHeader,
  type WorkspaceSectionHeaderContextAction,
} from './WorkspaceSectionHeader';

export interface HiddenItemsRowProps {
  /**
   * A named row, e.g. `Hidden projects`, keeps its label and count. Without
   * one it reads `More` / `Less` like `SidebarMoreRow`, with the count only
   * while collapsed.
   */
  readonly label?: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly dataTestId?: string;
  readonly touchTarget?: boolean;
  /** Right-click actions over every hidden item, such as Archive all. */
  readonly contextMenuActions?: readonly WorkspaceSectionHeaderContextAction[];
  readonly contextMenuLabel?: string;
}

/**
 * The hidden workspaces or worktrees row. It reads like the sidebar's More
 * row (`SidebarMoreRow`): no glyph, the label on the rows' title line and
 * the count in their trailing cell. It is built on the workspace header so
 * it keeps the header's right-click and touch actions menu.
 */
export function HiddenItemsRow({
  label,
  count,
  expanded,
  onToggle,
  dataTestId,
  touchTarget = false,
  contextMenuActions,
  contextMenuLabel,
}: HiddenItemsRowProps): JSX.Element {
  const hasActions =
    contextMenuActions !== undefined && contextMenuActions.length > 0;
  return (
    // The header fills its parent's height; pin it to the rows' 32px so it
    // matches every other More row wherever it is mounted.
    <div className={touchTarget ? 'min-h-11' : 'h-8'}>
      <WorkspaceSectionHeader
        name={label ?? (expanded ? 'Less' : 'More')}
        nameTone="secondary"
        contextMenuActions={hasActions ? contextMenuActions : undefined}
        contextMenuLabel={hasActions ? contextMenuLabel : undefined}
        // Touch has no right-click: a More actions button opens the same menu.
        optionsOpensContextMenu={hasActions}
        hideOptionsForFinePointer
        workspaceType="single-repo"
        worktreeCount={label === undefined && expanded ? 0 : count}
        textScale="sidebar"
        collapsed={!expanded}
        canToggleCollapse={count > 0}
        disableDrag
        showCollapseChevron={false}
        onToggleCollapse={onToggle}
        primaryButtonDataAttrs={
          dataTestId ? { 'data-testid': dataTestId } : undefined
        }
        touchTarget={touchTarget}
        // The rows' empty leading column, as on the More row.
        dragHandleSlot={
          <span className="h-5 w-5 shrink-0" aria-hidden="true" />
        }
      />
    </div>
  );
}
