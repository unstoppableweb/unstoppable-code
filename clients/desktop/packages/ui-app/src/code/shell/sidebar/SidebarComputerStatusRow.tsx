import type { JSX, ReactNode } from 'react';
import { ComputerIcon } from '@canopy/ui-shared/icons/AppIcons';
import { ListRowStatic } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export interface SidebarComputerStatusRowProps {
  /** The paired computer, as the person named it. */
  readonly computerName: string;
  /** Why its tasks aren't listed yet, as a sentence: `Connecting…`, `Needs an update`. */
  readonly status: string;
  /**
   * What the person can do about it, such as Update (CAN-7770). Always
   * shown, and usable while the row reads unavailable.
   */
  readonly actions?: ReactNode;
  readonly 'data-testid'?: string;
}

/**
 * The one row a paired computer shows in the sidebar while none of its tasks
 * have arrived and it can't be reached: connecting, or needing an update
 * (CAN-7766). It reads unavailable and says why; once the computer sends its
 * tasks, they list under their projects instead. A computer that needs an
 * update keeps this row, with its update in `actions`, until it connects.
 */
export function SidebarComputerStatusRow({
  computerName,
  status,
  actions,
  'data-testid': testId,
}: SidebarComputerStatusRowProps): JSX.Element {
  return (
    <ListRowStatic
      data-testid={testId}
      disabled
      icon={<ComputerIcon />}
      description={status}
      actions={actions}
      // The row's one action is why it is there: shown without a hover.
      actionsReveal={false}
    >
      {/* The computer's name is the person's own: replay masks it. */}
      <span className={REPLAY_MASK_CLASS}>{computerName}</span>
    </ListRowStatic>
  );
}
