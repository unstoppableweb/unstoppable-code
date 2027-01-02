'use client';

import { useCallback, useSyncExternalStore, type JSX } from 'react';
import {
  PipelineStatusPopover,
  type PipelineStatusPopoverEntry,
  type WorktreePipelineStatus,
} from '@canopy/ui-shared/components';

const NO_ENTRIES: PipelineStatusPopoverEntry[] = [];

export interface SidebarPipelineStatusPopoverProps {
  readonly anchorRect: DOMRect;
  readonly worktreeLocalId: string;
  readonly workspaceLocalId: string;
  readonly status: WorktreePipelineStatus;
  readonly listId?: string;
  readonly getEntries?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
  ) => PipelineStatusPopoverEntry[];
  readonly subscribeEntries?: (
    worktreeLocalId: string,
    workspaceLocalId: string,
    onChange: () => void,
  ) => () => void;
  readonly onPopoverMouseEnter?: () => void;
  readonly onPopoverMouseLeave?: () => void;
  readonly onListFocus?: () => void;
  readonly onListBlur?: () => void;
  readonly onListDismiss?: () => void;
  readonly onScrollableListReady?: (list: HTMLDivElement) => void;
}

export function SidebarPipelineStatusPopover({
  subscribeEntries,
  ...props
}: SidebarPipelineStatusPopoverProps): JSX.Element {
  return subscribeEntries ? (
    <LivePipelineStatusPopover {...props} subscribeEntries={subscribeEntries} />
  ) : (
    <PipelineStatusPopover
      anchorRect={props.anchorRect}
      entries={
        props.getEntries?.(props.worktreeLocalId, props.workspaceLocalId) ??
        NO_ENTRIES
      }
      status={props.status}
      listId={props.listId}
      onPopoverMouseEnter={props.onPopoverMouseEnter}
      onPopoverMouseLeave={props.onPopoverMouseLeave}
      onListFocus={props.onListFocus}
      onListBlur={props.onListBlur}
      onListDismiss={props.onListDismiss}
      onScrollableListReady={props.onScrollableListReady}
    />
  );
}

function LivePipelineStatusPopover({
  anchorRect,
  worktreeLocalId,
  workspaceLocalId,
  status,
  listId,
  getEntries,
  subscribeEntries,
  onPopoverMouseEnter,
  onPopoverMouseLeave,
  onListFocus,
  onListBlur,
  onListDismiss,
  onScrollableListReady,
}: SidebarPipelineStatusPopoverProps & {
  readonly subscribeEntries: NonNullable<
    SidebarPipelineStatusPopoverProps['subscribeEntries']
  >;
}): JSX.Element {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) =>
      subscribeEntries(worktreeLocalId, workspaceLocalId, onChange),
    [subscribeEntries, worktreeLocalId, workspaceLocalId],
  );
  const readEntries = useCallback(
    (): PipelineStatusPopoverEntry[] =>
      getEntries?.(worktreeLocalId, workspaceLocalId) ?? NO_ENTRIES,
    [getEntries, worktreeLocalId, workspaceLocalId],
  );
  const entries = useSyncExternalStore(subscribe, readEntries, readEntries);
  return (
    <PipelineStatusPopover
      anchorRect={anchorRect}
      entries={entries}
      status={status}
      listId={listId}
      onPopoverMouseEnter={onPopoverMouseEnter}
      onPopoverMouseLeave={onPopoverMouseLeave}
      onListFocus={onListFocus}
      onListBlur={onListBlur}
      onListDismiss={onListDismiss}
      onScrollableListReady={onScrollableListReady}
    />
  );
}
