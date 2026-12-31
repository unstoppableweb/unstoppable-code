import type { DeviceKind, DevicePlatform } from '@canopy/protocol/device-relay';
import type { DotTone } from '@canopy/ui-shared/components';

export const ADD_COMPUTER_LABEL = 'Add a computer…';
export const ADD_COMPUTER_ROW_LABEL = 'Add a computer';
export const COMPUTERS_LABEL = 'Computers';
export const CONTROL_RISK_SENTENCE =
  'can see and change everything on this computer, including running commands';
export const HOSTED_CONTROLLER_LIMITS =
  "Can't use terminals, answer approvals or delete work";
export const PAIR_DEVICE_LABEL = 'Pair a device';

export interface RemoteControllerLiveness {
  readonly connected: boolean;
  readonly hostedSessions: readonly unknown[];
}

export function isRemoteControllerLive(
  controller: RemoteControllerLiveness,
): boolean {
  return controller.connected || controller.hostedSessions.length > 0;
}

const DEVICE_KIND_LABELS: Record<DeviceKind, string> = {
  desktop: 'Computer',
  mobile: 'Phone',
  browser: 'Browser',
  hosted: 'Agents',
};

export function deviceKindLabel(kind: DeviceKind): string {
  return DEVICE_KIND_LABELS[kind];
}

const PLATFORM_LABELS: Record<DevicePlatform, string> = {
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
};

export function platformLabel(platform: DevicePlatform): string {
  return PLATFORM_LABELS[platform];
}

export type RemoteControlHostConnection =
  | 'idle'
  | 'connecting'
  | 'reconnecting'
  | 'connected'
  | 'error';

export type RemoteHostTone = 'connected' | 'pending' | 'failed' | 'idle';

export interface RemoteHostStatus {
  readonly label: string;
  readonly tone: RemoteHostTone;
}

export function remoteHostStatus(host: {
  readonly online: boolean;
  readonly connection: RemoteControlHostConnection;
}): RemoteHostStatus {
  switch (host.connection) {
    case 'connected':
      return { label: 'Connected', tone: 'connected' };
    case 'connecting':
      return { label: 'Connecting…', tone: 'pending' };
    case 'reconnecting':
      return { label: 'Reconnecting…', tone: 'pending' };
    case 'error':
      return { label: "Can't connect", tone: 'failed' };
    case 'idle':
      return host.online
        ? { label: 'Online', tone: 'idle' }
        : { label: 'Offline', tone: 'idle' };
  }
}

export function remoteHostDotTone(tone: RemoteHostTone): DotTone | null {
  switch (tone) {
    case 'connected':
      return 'success';
    case 'failed':
      return 'danger';
    case 'pending':
    case 'idle':
      return null;
  }
}
