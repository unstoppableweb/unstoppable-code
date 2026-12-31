import type {
  RemoteControlWorktreeSplitPrStatus,
  RemoteControlSessionShellState,
} from '@canopy/protocol/remote-control/shell';
import type { SplitPrProgressEvent } from '@canopy/desktop-shared/types/github';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';

type SplitPrProjection = Pick<
  RemoteControlSessionShellState['worktrees'][number],
  'splitPrStatus' | 'splitPrStatusMessage'
>;

export interface SplitPrProgressProjection {
  readonly status: RemoteControlWorktreeSplitPrStatus;
  readonly message: string;
}

export const SPLIT_PR_FAILED_STATUS_MESSAGE = 'Split PR failed';

const runtimeByWorktree = new Map<string, SplitPrProjection>();

function key(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}/${worktreeId}`;
}

export function setSplitPrRuntimeProjection(
  workspaceId: string,
  worktreeId: string,
  status: RemoteControlWorktreeSplitPrStatus,
  message: string,
): void {
  runtimeByWorktree.set(key(workspaceId, worktreeId), {
    splitPrStatus: status,
    splitPrStatusMessage:
      status === 'failed' ? SPLIT_PR_FAILED_STATUS_MESSAGE : message,
  });
  requestDesktopSessionSnapshotInvalidation('split-pr.set');
}

export function clearSplitPrRuntimeProjection(
  workspaceId: string,
  worktreeId: string,
): void {
  if (runtimeByWorktree.delete(key(workspaceId, worktreeId))) {
    requestDesktopSessionSnapshotInvalidation('split-pr.clear');
  }
}

export function getSplitPrRuntimeProjection(
  workspaceId: string,
  worktreeId: string,
): SplitPrProjection | undefined {
  return runtimeByWorktree.get(key(workspaceId, worktreeId));
}

export function projectSplitPrProgress(
  event: SplitPrProgressEvent,
): SplitPrProgressProjection {
  if (event.phase === 'done') {
    return {
      status: 'completed',
      message: 'All child PRs created',
    };
  }
  if (event.phase === 'error') {
    return {
      status: 'failed',
      message: SPLIT_PR_FAILED_STATUS_MESSAGE,
    };
  }
  if (event.phase === 'cancelled') {
    return {
      status: 'failed',
      message: event.message ?? 'Split cancelled',
    };
  }
  return {
    status: 'running',
    message: event.message ?? 'Preparing the split',
  };
}
