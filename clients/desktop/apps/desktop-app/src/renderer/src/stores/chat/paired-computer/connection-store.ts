import { create } from 'zustand';
import type { PairedComputerState } from '@canopy/desktop-shared/types';
import { pairedComputerAddress } from '@/stores/remoteControlStore';
import { registerPairedTeardown } from '@/lib/paired-teardown';

export interface PairedComputerConnectionEntry {
  readonly state: PairedComputerState;
  /** True once this device has reached `connected` in the current hold epoch. */
  readonly everConnected: boolean;
  /**
   * Monotonic counter incremented each time this device enters a new connected
   * session (initial connect, disconnect-to-reconnect, or explicit tunnel
   * `reconnected` update).
   */
  readonly connectionEpoch: number;
}

export interface PairedComputerConnectionStoreState {
  readonly byDevice: Readonly<Record<string, PairedComputerConnectionEntry>>;
}

const lastEpochByDevice = new Map<string, number>();
/**
 * Each device's capabilities as it last announced them while connected
 * (CAN-7779): an offline computer keeps them, so its terminal tabs stay
 * until it returns. Only teardown (sign-out, another account, unpairing)
 * clears them.
 */
const lastAnnouncedByDevice = new Map<string, readonly string[]>();

function nextConnectionEpoch(deviceId: string): number {
  const next = (lastEpochByDevice.get(deviceId) ?? 0) + 1;
  lastEpochByDevice.set(deviceId, next);
  return next;
}

export const usePairedComputerConnectionStore =
  create<PairedComputerConnectionStoreState>(() => ({
    byDevice: {},
  }));

export function publishPairedComputerConnectionState(
  deviceId: string,
  state: PairedComputerState,
): void {
  if (state.status === 'connected')
    lastAnnouncedByDevice.set(deviceId, state.capabilities);
  usePairedComputerConnectionStore.setState((current) => {
    const previous = current.byDevice[deviceId];
    const everConnected =
      state.status === 'connected' || previous?.everConnected === true;
    const enteringConnected =
      state.status === 'connected' && previous?.state.status !== 'connected';
    const hadComposer =
      previous?.state.status === 'connected' &&
      previous.state.capabilities.includes('composer');
    const hasComposer =
      state.status === 'connected' && state.capabilities.includes('composer');
    const composerReturned = !hadComposer && hasComposer;
    const connectionEpoch =
      enteringConnected || composerReturned
        ? nextConnectionEpoch(deviceId)
        : (previous?.connectionEpoch ?? lastEpochByDevice.get(deviceId) ?? 0);
    if (
      previous?.state === state &&
      previous.everConnected === everConnected &&
      previous.connectionEpoch === connectionEpoch
    ) {
      return current;
    }
    return {
      byDevice: {
        ...current.byDevice,
        [deviceId]: { state, everConnected, connectionEpoch },
      },
    };
  });
}

export function bumpPairedComputerConnectionEpoch(deviceId: string): void {
  usePairedComputerConnectionStore.setState((current) => {
    const previous = current.byDevice[deviceId];
    if (previous === undefined) return current;
    const connectionEpoch = nextConnectionEpoch(deviceId);
    return {
      byDevice: {
        ...current.byDevice,
        [deviceId]: {
          ...previous,
          everConnected: true,
          connectionEpoch,
        },
      },
    };
  });
}

export function clearPairedComputerConnectionState(deviceId?: string): void {
  usePairedComputerConnectionStore.setState((current) => {
    if (deviceId === undefined) {
      return Object.keys(current.byDevice).length === 0
        ? current
        : { byDevice: {} };
    }
    if (!(deviceId in current.byDevice)) return current;
    const next = { ...current.byDevice };
    delete next[deviceId];
    return { byDevice: next };
  });
}

/**
 * A state no session resumes from: the paired backend lets go of the
 * device on it. An `offline` or `error` session can still resume.
 */
export function isPairedSessionOver(
  state: PairedComputerState,
): state is Extract<PairedComputerState, { status: 'unavailable' }> {
  return (
    state.status === 'unavailable' &&
    (state.reason === 'not-paired' ||
      state.reason === 'ended' ||
      state.reason === 'remote-control-off' ||
      state.reason === 'one-window-off')
  );
}

export function pairedComputerConnectionForProject(
  state: PairedComputerConnectionStoreState,
  projectId: string,
): PairedComputerConnectionEntry | undefined {
  const parsed = pairedComputerAddress(projectId);
  if (parsed === null) return undefined;
  return state.byDevice[parsed.deviceId];
}

/** Whether the paired computer behind `projectId` ended its session. */
export function pairedSessionOverForProject(projectId: string): boolean {
  const entry = pairedComputerConnectionForProject(
    usePairedComputerConnectionStore.getState(),
    projectId,
  );
  return entry !== undefined && isPairedSessionOver(entry.state);
}

export function pairedComputerHasCapability(
  state: PairedComputerConnectionStoreState,
  projectId: string,
  capability: string,
): boolean {
  const entry = pairedComputerConnectionForProject(state, projectId);
  if (entry === undefined || entry.state.status !== 'connected') return false;
  return entry.state.capabilities.includes(capability);
}

/** Whether the computer behind `projectId` last announced `capability`. */
export function pairedComputerLastAnnounced(
  projectId: string,
  capability: string,
): boolean {
  const deviceId = pairedComputerAddress(projectId)?.deviceId;
  return (
    deviceId !== undefined &&
    lastAnnouncedByDevice.get(deviceId)?.includes(capability) === true
  );
}

registerPairedTeardown('last-announced paired capabilities', (drops) => {
  for (const deviceId of [...lastAnnouncedByDevice.keys()])
    if (drops(`computer-${deviceId}:announced`))
      lastAnnouncedByDevice.delete(deviceId);
});
