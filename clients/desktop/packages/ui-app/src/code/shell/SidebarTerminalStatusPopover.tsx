'use client';

import { useCallback, useSyncExternalStore, type JSX } from 'react';
import {
  TerminalStatusPopover,
  type TerminalPopoverRow,
  type WorktreeTerminalStatus,
} from '@canopy/ui-shared/components';

const NO_ROWS: TerminalPopoverRow[] = [];

export interface SidebarTerminalStatusPopoverProps {
  readonly anchorRect: DOMRect;
  readonly worktreeLocalId: string;
  readonly status: WorktreeTerminalStatus;
  readonly id?: string;
  readonly getRows?: (worktreeLocalId: string) => TerminalPopoverRow[];
  readonly subscribeRows?: (
    worktreeLocalId: string,
    onChange: () => void,
  ) => () => void;
}

export function SidebarTerminalStatusPopover({
  subscribeRows,
  ...props
}: SidebarTerminalStatusPopoverProps): JSX.Element {
  return subscribeRows ? (
    <LiveTerminalStatusPopover {...props} subscribeRows={subscribeRows} />
  ) : (
    <TerminalStatusPopover
      anchorRect={props.anchorRect}
      rows={props.getRows?.(props.worktreeLocalId) ?? NO_ROWS}
      status={props.status}
      id={props.id}
    />
  );
}

function LiveTerminalStatusPopover({
  anchorRect,
  worktreeLocalId,
  status,
  getRows,
  subscribeRows,
  id,
}: SidebarTerminalStatusPopoverProps & {
  readonly subscribeRows: NonNullable<
    SidebarTerminalStatusPopoverProps['subscribeRows']
  >;
}): JSX.Element {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) =>
      subscribeRows(worktreeLocalId, onChange),
    [subscribeRows, worktreeLocalId],
  );
  const readRows = useCallback(
    (): TerminalPopoverRow[] => getRows?.(worktreeLocalId) ?? NO_ROWS,
    [getRows, worktreeLocalId],
  );
  const rows = useSyncExternalStore(subscribe, readRows, readRows);
  return (
    <TerminalStatusPopover
      anchorRect={anchorRect}
      rows={rows}
      status={status}
      id={id}
    />
  );
}
