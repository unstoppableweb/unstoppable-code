import type { DeviceKind } from '@canopy/protocol/device-relay';
import type { IncomingSessionAuthorization } from '@canopy/remote-session';

export interface RelayHandshakeAdmission {
  serving(): boolean;
  peerKind(deviceId: string): DeviceKind | null;
  pairingPending(): boolean;
  paired(deviceId: string, publicKey: string): Promise<boolean>;
}

export async function admitRelayHandshake(
  request: IncomingSessionAuthorization,
  admission: RelayHandshakeAdmission,
): Promise<boolean> {
  if (!admission.serving() || request.delegation !== null) return false;
  if (admission.peerKind(request.peerDeviceId) !== 'browser') return false;
  if (request.purpose === 'pair') return admission.pairingPending();
  return (
    (await admission.paired(request.peerDeviceId, request.initiatorKey)) &&
    admission.serving()
  );
}
