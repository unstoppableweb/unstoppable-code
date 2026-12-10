import { memo, type JSX } from 'react';
import { useStore } from 'zustand';
import { WorktreeTopBar as SharedWorktreeTopBar } from '@canopy/ui-app';
import { RowComputerMarker } from '@canopy/ui-shared/components';
import { BranchIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { pairedComputerAddress } from '@/stores/remoteControlStore';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import { ActivityCardToggle } from '@/components/activity/ActivityCardControl';
import {
  pairedComputerUnavailableReason,
  pairedSidebarStore,
} from './paired-computers-sidebar-store';

export interface PairedWorktreeTopBarProps {
  /** The task's qualified project and task ids. */
  readonly projectId: string;
  readonly worktreeId: string;
}

/**
 * The top bar of a paired computer's task open in this window (CAN-8042):
 * the task's branch and the computer it runs on (its icon and name, CAN-8207),
 * read from the sidebar's
 * last snapshot of it. None of the local bar's git, PR, launch or layout
 * controls: each reads this computer's checkout. The Activity button stays,
 * since the task's chats show the Activity card (CAN-7777).
 */
export const PairedWorktreeTopBar = memo(function PairedWorktreeTopBar({
  projectId,
  worktreeId,
}: PairedWorktreeTopBarProps): JSX.Element {
  const project = pairedComputerAddress(projectId);
  const task = pairedComputerAddress(worktreeId);
  const computer = useStore(pairedSidebarStore, (state) =>
    task === null ? undefined : state.computers.get(task.deviceId),
  );
  const branch = computer?.structure?.tasks.find(
    (candidate) =>
      candidate.localId === task?.localId &&
      candidate.workspaceLocalId === project?.localId,
  )?.branch;
  return (
    <SharedWorktreeTopBar
      leadingAccessory={<CollapsedTitlebarToggle />}
      trailingAccessory={
        <ActivityCardToggle projectId={projectId} worktreeId={worktreeId} />
      }
      statusContent={
        // A branch name can name a customer: it takes the mask. A computer
        // name often holds its owner's name, so it is blocked in session
        // replay, its title included.
        <div className="flex min-w-0 flex-1 items-center gap-1.5 fg-secondary">
          {branch !== undefined && (
            <>
              <BranchIcon size="sm" />
              <span
                data-testid="worktree-top-branch"
                className={`${REPLAY_MASK_CLASS} min-w-0 truncate fg-primary/80`}
                title={branch}
              >
                {branch}
              </span>
            </>
          )}
          {computer !== undefined && (
            <span
              data-testid="paired-worktree-top-computer"
              className="ml-auto flex shrink-0 items-center gap-1 text-s"
            >
              {/* The sidebar row's marker: its tooltip also says why the
                  computer can't be reached right now. */}
              <RowComputerMarker
                computerName={computer.name}
                unavailableReason={pairedComputerUnavailableReason(
                  computer.status,
                )}
                testId="paired-worktree-top-computer-marker"
              />
              <span className={REPLAY_BLOCK_CLASS} title={computer.name}>
                {computer.name}
              </span>
            </span>
          )}
        </div>
      }
    />
  );
});
