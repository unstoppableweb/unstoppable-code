/**
 * What `/chat`'s connected-computer picker shows (CAN-5985), as a pure
 * function of the page's Remote Control mode and the direct owner's state.
 * The picker is the shared `RemoteControlComputerPicker` the desktop shows in
 * a window for a paired computer.
 *
 * | Mode                                              | Row  | Status         |
 * | ------------------------------------------------- | ---- | -------------- |
 * | direct, relay connected, session open             | yes  | Connected      |
 * | direct, relay reconnecting or suspended           | yes  | Reconnecting…  |
 * | direct otherwise, or checking with a selection    | yes  | Connecting…    |
 * | D1 offline                                        | yes  | Offline        |
 * | D2 host unsupported, D4 pair again, a failure     | yes  | Can't connect  |
 * |   opening the selected computer                   |      |                |
 * | account-level notices (D3, D5, reload, account    | no   |                |
 * |   failures), pairing, Portal, none                |      |                |
 *
 * The notice above the row explains every state but Connected; the row only
 * names the computer and carries the status for assistive technology.
 */
import type {
  RemoteControlComputerRow,
  RemoteHostStatus,
} from '@canopy/ui-app/remote-control';
import { remoteHostStatus } from '@canopy/ui-app/remote-control';
import type { DirectFailureCode, DirectState } from './protocol';
import type { DirectSelection, RemoteControlMode } from './remote-control-mode';

/**
 * Failures of the whole account or browser connection: their notice is the
 * whole story, and nothing the picker offers could succeed.
 */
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
  /** The paired computers in the owner's order, the selected one included. */
  readonly computers: readonly RemoteControlComputerRow[];
}

export interface DirectComputerPickerInput {
  readonly mode: RemoteControlMode;
  readonly state: DirectState | null;
  readonly selection: DirectSelection | null;
}

/** The selected computer's status, or `null` when the row is hidden. */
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
  // Presence of other computers is known only while the relay is connected;
  // otherwise their rows claim nothing.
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
  // The selected computer keeps a row to check even when the owner no longer
  // lists it (removed on the computer: D4).
  if (!selected)
    computers.unshift({ deviceId: selection.deviceId, name, status });
  return {
    current: { deviceId: selection.deviceId, name, status },
    computers,
  };
}

/** The stop item's label: it stops controlling, it never unpairs. */
export function stopControllingLabel(name: string): string {
  return `Stop controlling ${name}`;
}
