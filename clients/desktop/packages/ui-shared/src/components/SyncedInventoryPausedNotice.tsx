import type { JSX } from 'react';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { Notice } from '../primitives/Notice';

export interface SyncedInventoryPausedNoticeProps {
  readonly deviceName: string | null;
}

export function syncedInventoryPausedMessage(
  deviceName: string | null,
): string {
  const name = deviceName?.trim() ? deviceName.trim() : 'this computer';
  return `Lists from ${name} may be out of date. Syncing is paused while ${REMOTE_CONTROL_LABEL} is off.`;
}

export function SyncedInventoryPausedNotice({
  deviceName,
}: SyncedInventoryPausedNoticeProps): JSX.Element {
  return (
    <Notice
      intent="neutral"
      role="none"
      data-testid="synced-inventory-paused-notice"
    >
      <span className="min-w-0 break-words">
        {syncedInventoryPausedMessage(deviceName)}
      </span>
    </Notice>
  );
}
