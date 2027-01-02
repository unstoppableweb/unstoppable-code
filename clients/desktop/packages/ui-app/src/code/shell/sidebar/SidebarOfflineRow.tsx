import type { JSX } from 'react';
import { Cloud } from '@canopy/ui-shared/icons/AppIcons';
import { Button, ListRowStatic } from '@canopy/ui-shared/components';

export interface SidebarOfflineRowProps {
  readonly label: string;
  readonly onReconnect?: () => void;
  readonly 'data-testid'?: string;
  readonly reconnectTestId?: string;
}

export const CLOUD_PROJECTS_OFFLINE_LABEL = 'Cloud projects are offline';

export function SidebarOfflineRow({
  label,
  onReconnect,
  'data-testid': testId,
  reconnectTestId,
}: SidebarOfflineRowProps): JSX.Element {
  return (
    <ListRowStatic
      data-testid={testId}
      icon={<Cloud />}
      description={
        onReconnect && (
          <Button
            variant="link"
            onClick={onReconnect}
            data-testid={reconnectTestId}
          >
            Reconnect
          </Button>
        )
      }
    >
      {label}
    </ListRowStatic>
  );
}
