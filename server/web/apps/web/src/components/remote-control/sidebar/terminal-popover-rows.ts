import {
  useTerminalActivityStore,
  useTerminalStore,
  type TerminalRowLabelSources,
} from '@canopy/app-state/terminal';
import type { TerminalPopoverRow } from '@canopy/ui-shared/components';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import { webTerminalWorktreeKey } from '@/components/remote-control/terminal/use-web-terminal-selection-host';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  buildCloudTerminalPopoverRows,
  buildTerminalPopoverRows,
  type CloudTerminalPopoverInput,
} from '@/lib/canopy-client/sidebar-projection';

/**
 * The sidebar's `getTerminalPopoverRows` / `subscribeTerminalPopoverRows`
 * pair. An open popover reads `read` as an external-store snapshot, so it
 * returns the same array until a row's rows change by value.
 */
export interface TerminalPopoverRowsQuery {
  /**
   * A cloud task's rows come from the shared terminal stores (activity entries
   * plus the terminal layout/name snapshot); a Remote Control row's from the
   * desktop's `terminalSessions` in `state`.
   */
  readonly read: (
    state: RemoteControlSessionShellState,
    worktreeLocalId: string,
  ) => TerminalPopoverRow[];
  /**
   * Notifies a cloud task's open popover on every activity and terminal
   * layout/name change, which can move its rows while the task's aggregate
   * badge stays the same. Remote Control rows change only with `state`.
   */
  readonly subscribe: (
    worktreeLocalId: string,
    onChange: () => void,
  ) => () => void;
}

const NO_GROUPS: TerminalRowLabelSources['groups'] = [];
const NO_ORDINALS: TerminalRowLabelSources['groupOrdinals'] = {};

/** A task's popover inputs. Session output and scrollback are never read. */
function cloudTerminalPopoverInput(
  worktreeKey: string,
): CloudTerminalPopoverInput {
  const terminals = useTerminalStore.getState();
  const bucket = terminals.worktrees[worktreeKey];
  return {
    entries: useTerminalActivityStore.getState().entriesByWorktree[worktreeKey],
    terminalIds: bucket ? Object.keys(bucket.sessions) : [],
    labels: {
      terminalCustomNames: terminals.terminalCustomNames,
      groupCustomNames: terminals.groupCustomNames,
      groupOrdinals: bucket?.groupOrdinals ?? NO_ORDINALS,
      groups: bucket?.groups ?? NO_GROUPS,
    },
  };
}

function sameRows(
  first: readonly TerminalPopoverRow[],
  second: readonly TerminalPopoverRow[],
): boolean {
  return (
    first.length === second.length &&
    first.every((row, index) => {
      const other = second[index];
      return (
        other !== undefined &&
        row.terminalId === other.terminalId &&
        row.label === other.label &&
        row.statusText === other.statusText &&
        row.statusClass === other.statusClass &&
        row.dotTone === other.dotTone
      );
    })
  );
}

export function createTerminalPopoverRowsQuery(): TerminalPopoverRowsQuery {
  // The last rows handed out per sidebar row, so an unchanged read returns
  // the same array.
  const lastRows = new Map<string, TerminalPopoverRow[]>();
  return {
    read: (state, worktreeLocalId): TerminalPopoverRow[] => {
      const worktree = state.worktrees.find(
        (candidate) => candidate.localId === worktreeLocalId,
      );
      const rows =
        worktree?.backend === 'cloud'
          ? buildCloudTerminalPopoverRows(
              cloudTerminalPopoverInput(
                webTerminalWorktreeKey(
                  worktree.workspaceLocalId,
                  worktree.localId,
                ),
              ),
            )
          : buildTerminalPopoverRows(state, worktreeLocalId);
      const previous = lastRows.get(worktreeLocalId);
      if (previous !== undefined && sameRows(previous, rows)) return previous;
      lastRows.set(worktreeLocalId, rows);
      return rows;
    },
    subscribe: (worktreeLocalId, onChange): (() => void) => {
      if (!isCloudLocalId(worktreeLocalId)) return (): void => {};
      const stopActivity = useTerminalActivityStore.subscribe(onChange);
      const stopTerminals = useTerminalStore.subscribe(onChange);
      return (): void => {
        stopActivity();
        stopTerminals();
      };
    },
  };
}
