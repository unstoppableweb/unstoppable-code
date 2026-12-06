import type { JSX } from 'react';
import { EmptyStateRow } from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

/**
 * A section whose paired computer needs an update first (CAN-7777). The name
 * is this computer's own record of it, masked for session replay.
 */
export function PairedActivityUpdateNotice({
  projectId,
}: {
  readonly projectId: string;
}): JSX.Element {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  const name = useRemoteControlStore(
    (store) =>
      store.state.hosts.find((host) => host.deviceId === deviceId)?.name,
  );
  return (
    <EmptyStateRow
      title={
        // One span: the row lays its title out as flex, which drops the
        // spaces between separate text and element children.
        <span>
          Update{' '}
          {name === undefined ? (
            'that computer'
          ) : (
            <span className={POSTHOG_REPLAY_MASK_CLASS}>{name}</span>
          )}{' '}
          to see this here
        </span>
      }
    />
  );
}
