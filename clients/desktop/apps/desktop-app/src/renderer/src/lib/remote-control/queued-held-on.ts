import { useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import type { QueuedMessageHeldOn } from '@canopy/ui-shared';
import {
  pairedComputerAddress,
  useRemoteControlStore,
} from '@/stores/remoteControlStore';

/**
 * Set when this desktop controls the computer a chat runs on (a window in
 * remote mode, or a paired computer's chat in one window): a row that
 * computer holds after a restart can only be sent there (CAN-7947). The
 * name is this desktop's own pairing record for it, never host-sent text.
 */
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
