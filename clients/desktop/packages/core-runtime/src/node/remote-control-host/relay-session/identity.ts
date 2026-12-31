import type { CoreRemoteControlHostIdentity } from '@canopy/protocol/canopy-core';
import {
  restoreDeviceIdentity,
  type DeviceIdentity,
} from '@canopy/remote-session';
import {
  remoteControlHostKeyUnavailable,
  type RemoteControlHostKey,
} from '../host-key';

export interface RelayHostKey {
  identity(): DeviceIdentity;
  drop(): void;
}

export type RelayHostSigner = (
  key: Pick<RemoteControlHostKey, 'withSessionKey'>,
  host: CoreRemoteControlHostIdentity,
) => Promise<RelayHostKey>;

export const openRelayHostKey: RelayHostSigner = async (key, host) => {
  let held: DeviceIdentity | null = await key
    .withSessionKey(async (pkcs8) => {
      const bytes = new Uint8Array(pkcs8);
      const privateKey = await crypto.subtle
        .importKey('pkcs8', bytes, { name: 'Ed25519' }, false, ['sign'])
        .finally(() => {
          bytes.fill(0);
          pkcs8.fill(0);
        });
      return restoreDeviceIdentity(privateKey, host.publicKey);
    })
    .catch(() => {
      throw remoteControlHostKeyUnavailable();
    });
  if (held.deviceId !== host.deviceId) throw remoteControlHostKeyUnavailable();
  return {
    identity: () => {
      if (held === null) throw new Error('The host key was dropped.');
      return held;
    },
    drop: () => {
      held = null;
    },
  };
};
