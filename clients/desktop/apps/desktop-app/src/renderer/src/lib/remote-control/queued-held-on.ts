import { useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import type { QueuedMessageHeldOn } from '@canopy/ui-shared';
import {
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

export function useQueuedHeldOn(
  projectId: string | undefined,
): QueuedMessageHeldOn | undefined {
  const host = useRemoteControlStore(
    useShallow((store) => {
      const deviceId =
        store.context.mode === 'remote'
          ? store.context.deviceId
          : projectId === undefined
            ? undefined
            : pairedComputerAddress(projectId)?.deviceId;
      return {
        controls: deviceId !== undefined,
        name: store.state.hosts.find((entry) => entry.deviceId === deviceId)
          ?.name,
      };
    }),
  );
  return useMemo(
    () =>
      host.controls ? (host.name ? { hostLabel: host.name } : {}) : undefined,
    [host.controls, host.name],
  );
}
