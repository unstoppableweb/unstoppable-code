import type {
  DeviceKind,
  DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import type { RelayTransport } from '@canopy/remote-session';
import type { RelayHostInfo } from './hello';

export interface RemoteControlRelayAccount {
  readonly accountId: string;
}

export interface RemoteControlRelayDevice {
  readonly deviceId: string;
  readonly accountId: string;
}

export interface RemoteControlRelayAccountBinding {
  current(): RemoteControlRelayAccount | null;
  problem(): string | null;
  settled(): boolean;
  confirm(): Promise<RemoteControlRelayAccount | null>;
  onChange(listener: () => void): () => void;
  mintToken(
    request: RemoteControlRelayDevice,
  ): Promise<DeviceRelayTokenResponse>;
  revokeDevice(request: RemoteControlRelayDevice): Promise<void>;
}

export class RelayTokenRefusedError extends Error {
  override readonly name = 'RelayTokenRefusedError';
}

export interface RemoteControlRelayConnection {
  readonly transport: RelayTransport;
  getPeer(deviceId: string): { readonly kind?: DeviceKind } | null;
  connected(): boolean;
  announce?(): void;
  start(): void;
  stop(): void;
}

export interface RemoteControlRelayConnector {
  connect(request: {
    readonly host: { readonly deviceId: string; readonly publicKey: string };
    readonly hostInfo: RelayHostInfo;
    readonly account: RemoteControlRelayAccount;
    readonly mintToken: () => Promise<DeviceRelayTokenResponse>;
    readonly onProblem: (reason: string | null) => void;
  }): RemoteControlRelayConnection;
}
