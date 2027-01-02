import type { JSX } from 'react';
import type { DevicePlatform } from '@canopy/protocol/device-relay';
import { EmptyStateRow } from '@canopy/ui-shared/components';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

function pairedOutputUnavailableOn(
  platform: DevicePlatform | undefined,
): boolean {
  return platform === 'win32';
}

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

export function PairedOutputUnavailableNotice({
  projectId,
}: {
  readonly projectId: string;
}): JSX.Element {
  return <PairedActivityUpdateNotice projectId={projectId} backgroundOutput />;
}
