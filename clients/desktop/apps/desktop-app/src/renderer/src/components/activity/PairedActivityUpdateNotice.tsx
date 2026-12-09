import type { JSX } from 'react';
import type { DevicePlatform } from '@canopy/protocol/device-relay';
import { EmptyStateRow } from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

/**
 * Whether a computer on `platform` can't serve background output at all:
 * without file owners, as on Windows, it never offers it, so an update
 * wouldn't help (CAN-9163).
 */
function pairedOutputUnavailableOn(
  platform: DevicePlatform | undefined,
): boolean {
  return platform === 'win32';
}

/**
 * A section whose paired computer needs an update first (CAN-7777). The name
 * is this computer's own record of it, masked for session replay. For
 * background output, a computer that can't serve it says so instead.
 */
export function PairedActivityUpdateNotice({
  projectId,
  backgroundOutput = false,
}: {
  readonly projectId: string;
  readonly backgroundOutput?: boolean;
}): JSX.Element {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  const host = useRemoteControlStore((store) =>
    store.state.hosts.find((entry) => entry.deviceId === deviceId),
  );
  const name =
    host === undefined ? (
      'that computer'
    ) : (
      <span className={POSTHOG_REPLAY_MASK_CLASS}>{host.name}</span>
    );
  return (
    <EmptyStateRow
      title={
        // One span: the row lays its title out as flex, which drops the
        // spaces between separate text and element children.
        backgroundOutput && pairedOutputUnavailableOn(host?.platform) ? (
          <span>
            {name}
            {" can't show background output here yet"}
          </span>
        ) : (
          <span>Update {name} to see this here</span>
        )
      }
    />
  );
}

/**
 * The background output dialog's row for a paired computer that doesn't
 * serve its output: an update notice, or for a Windows computer a note that
 * it can't show it (CAN-9163).
 */
export function PairedOutputUnavailableNotice({
  projectId,
}: {
  readonly projectId: string;
}): JSX.Element {
  return <PairedActivityUpdateNotice projectId={projectId} backgroundOutput />;
}
