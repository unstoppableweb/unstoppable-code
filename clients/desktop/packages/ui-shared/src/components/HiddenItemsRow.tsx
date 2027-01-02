import type { JSX } from 'react';
import {
  WorkspaceSectionHeader,
  type WorkspaceSectionHeaderContextAction,
} from './WorkspaceSectionHeader';

export interface HiddenItemsRowProps {
  readonly label?: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly dataTestId?: string;
  readonly touchTarget?: boolean;
  readonly contextMenuActions?: readonly WorkspaceSectionHeaderContextAction[];
  readonly contextMenuLabel?: string;
}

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
    <div className={touchTarget ? 'min-h-11' : 'h-8'}>
      <WorkspaceSectionHeader
        name={label ?? (expanded ? 'Less' : 'More')}
        nameTone="secondary"
        contextMenuActions={hasActions ? contextMenuActions : undefined}
        contextMenuLabel={hasActions ? contextMenuLabel : undefined}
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
        dragHandleSlot={
          <span className="h-5 w-5 shrink-0" aria-hidden="true" />
        }
      />
    </div>
  );
}
