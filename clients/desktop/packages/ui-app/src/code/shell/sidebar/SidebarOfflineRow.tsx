import type { JSX } from 'react';
import { Cloud } from '@canopy/ui-shared/icons/AppIcons';
import { Button, ListRowStatic } from '@canopy/ui-shared/components';

export interface SidebarOfflineRowProps {
  /** The section that is offline, for example `Cloud chats are offline`. */
  readonly label: string;
  /** Absent when the host reconnects on its own. */
  readonly onReconnect?: () => void;
  readonly 'data-testid'?: string;
  readonly reconnectTestId?: string;
}

/**
 * What the web rail's offline row says on every route: the whole cloud leg
 * (its projects and their chats) is what stopped updating. Desktop names the
 * same leg "Cloud chats", as its other cloud copy does.
 */
export const CLOUD_PROJECTS_OFFLINE_LABEL = 'Cloud projects are offline';

/**
 * The row a cloud sidebar section shows while its core is offline. The rows
 * last listed stay above it (CAN-6374); the row says why nothing new arrives
 * and, where the host can read again, offers Reconnect.
 */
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
