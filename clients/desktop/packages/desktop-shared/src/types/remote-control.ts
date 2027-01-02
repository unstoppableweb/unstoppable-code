import type { DeviceKind, DevicePlatform } from '@canopy/protocol/device-relay';
import type {
  MessagingDesktopSetupTarget,
  MessagingThisComputerSetupFailure as ProtocolMessagingThisComputerSetupFailure,
} from '@canopy/protocol/messaging-channels/desktop-setup';
import type { CloudProjectBinding } from '@canopy/protocol/project-identity';
import type { RemoteHostUpdateStatus } from '@canopy/protocol/remote-control';

export type { RemoteHostUpdateStatus } from '@canopy/protocol/remote-control';

export type RemoteControlContext =
  | { mode: 'local' }
  | {
      mode: 'remote';
      deviceId: string;
      name: string;
      platform: DevicePlatform;
    };

export type RemoteRelayStatus =
  | 'stopped'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'unavailable';

export type RemoteHostConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'error';

export interface RemoteControlDevice {
  deviceId: string;
  name: string;
  platform: DevicePlatform;
}

export interface RemoteControlHost extends RemoteControlDevice {
  pairedAt: string;
  online: boolean;
  connection: RemoteHostConnectionStatus;
  error: string | null;
  ended: boolean;
  update: RemoteHostUpdateStatus | null;
}

export interface RemoteControlHostedSession {
  deviceId: string;
  expiresAt: string;
}

export interface RemoteControlController extends RemoteControlDevice {
  kind: DeviceKind;
  pairedAt: string;
  online: boolean;
  connected: boolean;
  hostedSessions: RemoteControlHostedSession[];
}

export type RemoteOutgoingPairingStatus =
  | 'connecting'
  | 'awaiting-approval'
  | 'approved'
  | 'rejected'
  | 'failed';

export interface RemoteOutgoingPairing extends RemoteControlDevice {
  status: RemoteOutgoingPairingStatus;
  code: string | null;
  error: string | null;
}

export interface RemoteIncomingPairing extends RemoteControlDevice {
  pairingId: string;
  kind: DeviceKind;
  code: string;
}

export interface RemoteControlPairingWindowState {
  expiresAt: string;
}

export interface RemoteControlOpenPairingWindowResult {
  link: string;
  expiresAt: string;
}

export type RemoteControlPairingWindowCloseReason =
  | 'expired'
  | 'replaced'
  | 'closed'
  | 'disabled'
  | 'consumed';

export type RemoteControlPairingRequestOutcome =
  | 'approved'
  | 'declined'
  | 'cancelled'
  | 'timed-out'
  | 'failed';

export type RemoteControlPairingEvent =
  | { type: 'window-opened'; expiresAt: string }
  | { type: 'window-closed'; reason: RemoteControlPairingWindowCloseReason }
  | { type: 'request'; pairing: RemoteIncomingPairing }
  | {
      type: 'request-ended';
      pairingId: string;
      outcome: RemoteControlPairingRequestOutcome;
    }
  | {
      type: 'paired';
      deviceId: string;
      name: string;
      kind: DeviceKind;
      method: 'link' | 'code' | 'expected';
    };

export interface RemoteControlInstallIdResult {
  installId: string;
}

export type RemoteControlInventoryDeleteStatus = 'idle' | 'pending' | 'failed';

export interface RemoteControlComputerName {
  name: string | null;
  hostName: string;
  unreadable: boolean;
}

export type RemoteControlComputerNameProblem =
  | 'not_accepted'
  | 'not_saved'
  | 'unconfirmed'
  | 'unreachable'
  | 'other_version';

export interface RemoteControlSetComputerNameResult {
  state: RemoteControlState;
  problem: RemoteControlComputerNameProblem | null;
}

export interface RemoteControlState {
  available: boolean;
  signedIn: boolean;
  relayStatus: RemoteRelayStatus;
  relayDetail: string | null;
  thisDevice: RemoteControlDevice | null;
  computerName?: RemoteControlComputerName;
  allowIncoming: boolean;
  allowRemoteUpdates: boolean;
  allowWebPreview: boolean;
  webPreviewChoiceUnread?: boolean;
  inventorySyncEnabled?: boolean;
  inventoryDeleteStatus?: RemoteControlInventoryDeleteStatus;
  hosts: RemoteControlHost[];
  controllers: RemoteControlController[];
  discoverable: RemoteControlDevice[];
  outgoingPairing: RemoteOutgoingPairing | null;
  incomingPairings: RemoteIncomingPairing[];
  pairingWindow: RemoteControlPairingWindowState | null;
}

export interface RemoteControlGetStateRequest {
  discover?: boolean;
}

export interface RemoteControlRespondToPairingRequest {
  pairingId: string;
  approve: boolean;
}

export type RemoteControlHostUpdateAction = 'update' | 'restart-now' | 'cancel';

export type PairedComputerUpdateAction =
  | RemoteControlHostUpdateAction
  | 'reconnect';

export interface RemoteControlUpdateHostRequest {
  deviceId: string;
  action: RemoteControlHostUpdateAction;
}

export interface RemoteControlForgetDeviceRequest {
  deviceId: string;
  role: 'host' | 'controller';
}

export type RemotePathPickerMode = 'directory' | 'file';

export interface RemotePathPickerRequest {
  requestId: string;
  mode: RemotePathPickerMode;
  title: string;
}

export interface RemotePathPickerResponse {
  requestId: string;
  path: string | null;
}

export interface RemoteDirectoryListRequest {
  path: string | null;
}

export interface RemoteDirectoryEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
}

export interface RemoteDirectoryListing {
  path: string;
  parent: string | null;
  entries: RemoteDirectoryEntry[];
}

export const REMOTE_UPLOAD_MAX_BYTES = 240 * 1024 * 1024;

export const REMOTE_UPLOAD_TOO_LARGE_MESSAGE =
  'File is too large to send to the other computer.';

export type MessagingThisComputerSetupFailure =
  ProtocolMessagingThisComputerSetupFailure;

export type MessagingThisComputerSetupResult =
  | {
      ok: true;
      remoteId: string;
    }
  | { ok: false; reason: MessagingThisComputerSetupFailure };

export type SlackConnectThisComputerFailure =
  | MessagingThisComputerSetupFailure
  | 'identity_changed'
  | 'too_many_attempts'
  | 'browser_failed';

export type SlackConnectThisComputerResult =
  | { ok: true }
  | { ok: false; reason: SlackConnectThisComputerFailure };

export interface RemoteControlApi {
  getContext(): RemoteControlContext;
  getState(request?: RemoteControlGetStateRequest): Promise<RemoteControlState>;
  onStateChanged(listener: (state: RemoteControlState) => void): () => void;
  openMachine(deviceId: string | null): Promise<void>;
  setAllowIncoming(allow: boolean): Promise<RemoteControlState>;
  setComputerName(name: string): Promise<RemoteControlSetComputerNameResult>;
  setAllowRemoteUpdates(allow: boolean): Promise<RemoteControlState>;
  setAllowWebPreview(allow: boolean): Promise<RemoteControlState>;
  setInventorySyncEnabled(enabled: boolean): Promise<RemoteControlState>;
  openPairingWindow(): Promise<RemoteControlOpenPairingWindowResult>;
  onPairingEvent(
    listener: (event: RemoteControlPairingEvent) => void,
  ): () => void;
  startPairing(deviceId: string): Promise<RemoteControlState>;
  cancelPairing(): Promise<RemoteControlState>;
  respondToPairing(
    request: RemoteControlRespondToPairingRequest,
  ): Promise<RemoteControlState>;
  forgetDevice(
    request: RemoteControlForgetDeviceRequest,
  ): Promise<RemoteControlState>;
  disconnectController(deviceId: string): Promise<RemoteControlState>;
  updateHost(request: RemoteControlUpdateHostRequest): Promise<void>;
  onPathPickerRequest(
    listener: (request: RemotePathPickerRequest) => void,
  ): () => void;
  resolvePathPicker(response: RemotePathPickerResponse): Promise<void>;
  listDirectory(
    request: RemoteDirectoryListRequest,
  ): Promise<RemoteDirectoryListing>;
  connectSlackThisComputer(): Promise<SlackConnectThisComputerResult>;
  prepareThisComputerForMessaging(
    channel: MessagingDesktopSetupTarget,
  ): Promise<MessagingThisComputerSetupResult>;
}

export interface PairedComputerVersion {
  protocolVersion: number;
  appVersion: string;
}

export type PairedComputerUpdateReason =
  | 'computer-too-old'
  | 'computer-without-one-window'
  | 'this-computer-older';

export type PairedComputerUnavailableReason =
  | 'not-paired'
  | 'remote-control-off'
  | 'one-window-off'
  | 'offline'
  | 'ended'
  | 'error';

export type PairedComputerState =
  | { status: 'idle' }
  | { status: 'connecting' }
  | {
      status: 'connected';
      version: PairedComputerVersion;
      capabilities: string[];
      codexPersistentEffort?: true;
    }
  | {
      status: 'needs-update';
      reason: PairedComputerUpdateReason;
      computerVersion: PairedComputerVersion | null;
      computerAppVersion: string;
      thisComputerVersion: PairedComputerVersion;
      update: RemoteHostUpdateStatus | null;
    }
  | {
      status: 'unavailable';
      reason: PairedComputerUnavailableReason;
      message: string | null;
    };

export type PairedComputerUpdate =
  | { type: 'push'; channel: string; args: unknown[] }
  | { type: 'reconnected' };

export interface PairedComputerHoldResult {
  holdId: string;
  state: PairedComputerState;
}

export type PairedComputerWindowEvent =
  | ({ deviceId: string } & PairedComputerUpdate)
  | { deviceId: string; type: 'state'; state: PairedComputerState };

export interface PairedComputerLocalProjectFacts {
  cloudBinding: CloudProjectBinding | null;
  repositoryRemotes: (string | null)[];
}

export interface PairedComputersApi {
  hold(
    deviceId: string,
    options?: { joinOnly?: boolean },
  ): Promise<PairedComputerHoldResult>;
  release(holdId: string): Promise<void>;
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
  update(deviceId: string, action: PairedComputerUpdateAction): Promise<void>;
  localProjectFacts(
    projectIds: string[],
  ): Promise<Record<string, PairedComputerLocalProjectFacts>>;
  onUpdate(
    deviceId: string,
    listener: (update: PairedComputerUpdate) => void,
  ): () => void;
  onStateChanged(
    deviceId: string,
    listener: (state: PairedComputerState) => void,
  ): () => void;
}
