import type {
  RelayClientDiagnostic,
  RelayConnectionStatus,
} from './transport/relay-client';
import type { SessionClosedEvent } from './transport/session-manager';

export type RemoteRelayStopCause =
  | 'account_changed'
  | 'signed_out'
  | 'not_wanted'
  | 'dispose';

export interface RemoteRelayStoppedDiagnostic {
  cause: RemoteRelayStopCause;
  accountFormChanged?: boolean;
  relayStatus: RelayConnectionStatus;
  uptimeMs: number;
  hostSessions: number;
  hostConnections: number;
}

export type RemoteControlDiagnostic =
  | {
      kind: 'remote_relay_connection';
      remoteRelayConnection: RelayClientDiagnostic;
    }
  | { kind: 'remote_session_closed'; remoteSessionClosed: SessionClosedEvent }
  | {
      kind: 'remote_relay_stopped';
      remoteRelayStopped: RemoteRelayStoppedDiagnostic;
    };
