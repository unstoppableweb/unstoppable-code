import type { JSX, ReactNode } from 'react';
import { ComputerIcon } from '@canopy/ui-shared/icons/AppIcons';
import { ListRowStatic } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export interface SidebarComputerStatusRowProps {
  readonly computerName: string;
  readonly status: string;
  readonly actions?: ReactNode;
  readonly 'data-testid'?: string;
}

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
      actionsReveal={false}
    >
      <span className={REPLAY_MASK_CLASS}>{computerName}</span>
    </ListRowStatic>
  );
}
