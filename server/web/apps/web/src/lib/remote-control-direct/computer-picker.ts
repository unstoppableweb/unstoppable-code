import type {
  RemoteControlComputerRow,
  RemoteHostStatus,
} from '@canopy/ui-app/remote-control';
import { remoteHostStatus } from '@canopy/ui-app/remote-control';
import type { DirectFailureCode, DirectState } from './protocol';
import type { DirectSelection, RemoteControlMode } from './remote-control-mode';

const ACCOUNT_FAILURES: ReadonlySet<DirectFailureCode> = new Set([
  'browser_unsupported',
  'identity_unavailable',
  'relay_unsupported',
  'unauthorized',
  'feature_disabled',
  'entitlement_denied',
  'entitlement_unavailable',
  'origin_mismatch',
  'too_many_devices',
  'superseded',
]);

const CONNECTED = remoteHostStatus({ online: true, connection: 'connected' });
const CONNECTING = remoteHostStatus({ online: true, connection: 'connecting' });
const RECONNECTING = remoteHostStatus({
  online: true,
  connection: 'reconnecting',
});
const OFFLINE = remoteHostStatus({ online: false, connection: 'idle' });
const CANT_CONNECT = remoteHostStatus({ online: true, connection: 'error' });

export interface DirectComputerPicker {
  readonly current: {
    readonly deviceId: string;
    readonly name: string;
    readonly status: RemoteHostStatus;
  };
  readonly computers: readonly RemoteControlComputerRow[];
}

export interface DirectComputerPickerInput {
  readonly mode: RemoteControlMode;
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
}

function currentStatus(
  mode: RemoteControlMode,
  state: DirectState | null,
): RemoteHostStatus | null {
  switch (mode.kind) {
    case 'direct': {
      const connection = state?.connection;
      if (connection === 'reconnecting' || connection === 'suspended')
        return RECONNECTING;
      return connection === 'connected' && mode.computer.session === 'open'
        ? CONNECTED
        : CONNECTING;
    }
    case 'checking':
      return CONNECTING;
    case 'notice':
      switch (mode.notice.kind) {
        case 'offline':
          return OFFLINE;
        case 'host_unsupported':
        case 'pair_again':
          return CANT_CONNECT;
        case 'failure':
          return ACCOUNT_FAILURES.has(mode.notice.code) ? null : CANT_CONNECT;
        case 'browser_unsupported':
        case 'account_unavailable':
        case 'reload':
          return null;
      }
      return null;
    case 'pairing':
    case 'none':
      return null;
  }
  return null;
}

export function directComputerPicker({
  mode,
  state,
  selection,
}: DirectComputerPickerInput): DirectComputerPicker | null {
  if (selection === null) return null;
  const status = currentStatus(mode, state);
  if (status === null) return null;
  const listed = state?.computers ?? [];
  const selected = listed.find(
    (computer) => computer.deviceId === selection.deviceId,
  );
  const name =
    (mode.kind === 'direct' ? mode.computer.name : selected?.name) ||
    selection.name;
  const presenceKnown = state?.connection === 'connected';
  const computers: RemoteControlComputerRow[] = [];
  for (const computer of listed) {
    if (computer.deviceId === selection.deviceId) {
      computers.push({ deviceId: computer.deviceId, name, status });
    } else if (computer.paired === 'paired') {
      computers.push({
        deviceId: computer.deviceId,
        name: computer.name,
        status: presenceKnown
          ? remoteHostStatus({ online: computer.online, connection: 'idle' })
          : null,
      });
    }
  }
  if (!selected)
    computers.unshift({ deviceId: selection.deviceId, name, status });
  return {
    current: { deviceId: selection.deviceId, name, status },
    computers,
  };
}

export function stopControllingLabel(name: string): string {
  return `Stop controlling ${name}`;
}
