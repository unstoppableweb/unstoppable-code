import {
  CORE_REMOTE_CONTROL_HOST_MAX_DEVICES,
  type CoreRemoteControlHostDevice,
} from '@canopy/protocol/canopy-core';
import {
  HelloParamsSchema,
  PairRequestParamsSchema,
  REMOTE_METHODS,
  UnknownRemoteMethodError,
  type PairRequestParams,
  type PairRequestResult,
} from '@canopy/protocol/remote-control';
import { RpcPeer, type SecureSession } from '@canopy/remote-session';
import { remoteControlDeviceIdForPublicKey } from '../../vault/remote-control-device-id-record';
import { pairingProofMatches } from '../pairing-proof';
import type { RemoteControlHostState } from '../state';
import { relayHostHello, type RelayHostInfo } from './hello';

export function serveRelayPairing(
  session: SecureSession,
  options: {
    readonly state: RemoteControlHostState;
    readonly hostInfo: RelayHostInfo;
    readonly hostPublicKey: string;
    readonly serving: () => boolean;
    readonly regranted: (deviceId: string) => void;
    readonly hold: () => () => void;
  },
): RpcPeer {
  const { state, hostInfo, hostPublicKey, serving, regranted, hold } = options;
  let requested = false;
  let closed = false;
  const live = (): boolean => !closed && serving();

  const rollBack = async (
    pinned: CoreRemoteControlHostDevice,
    replaced: {
      readonly row: CoreRemoteControlHostDevice;
      readonly index: number;
    } | null,
  ): Promise<void> => {
    const now = await state.store.read().catch(() => null);
    if (now === null || !now.devices.some((device) => samePin(device, pinned)))
      return;
    const devices = now.devices.filter((device) => !samePin(device, pinned));
    if (replaced)
      devices.splice(Math.min(replaced.index, devices.length), 0, replaced.row);
    await state.store.write({ ...now, devices }).catch(() => undefined);
  };

  const pinSpent = async (
    request: PairRequestParams,
    workspaceIds: string[],
  ): Promise<boolean> => {
    const file = await state.store.read();
    if (!live() || !file.enabled || file.host?.publicKey !== hostPublicKey)
      return false;
    const raw = Buffer.from(session.handshake.peerPublicKey, 'base64url');
    const publicKey = raw.toString('base64url');
    const deviceId = remoteControlDeviceIdForPublicKey(raw);
    if (deviceId === null || deviceId !== session.peerDeviceId) return false;
    const devices = file.devices.filter(
      (device) => device.deviceId !== deviceId,
    );
    if (devices.length >= CORE_REMOTE_CONTROL_HOST_MAX_DEVICES) return false;
    const pinned: CoreRemoteControlHostDevice = {
      deviceId,
      publicKey,
      label: request.name,
      pairedAt: new Date(state.now()).toISOString(),
      workspaceIds,
    };
    const index = file.devices.findIndex(
      (device) => device.deviceId === deviceId,
    );
    const row = index === -1 ? undefined : file.devices[index];
    const replaced = row === undefined ? null : { row, index };
    const again = replaced !== null;
    if (again) regranted(deviceId);
    try {
      let landed: boolean;
      try {
        await state.store.write({ ...file, devices: [...devices, pinned] });
        landed = true;
      } catch {
        const now = await state.store.read().catch(() => null);
        landed =
          now !== null &&
          now.enabled &&
          now.host?.publicKey === hostPublicKey &&
          now.devices.some((device) => samePin(device, pinned));
      }
      if (!landed) return false;
      if (live()) return true;
      await rollBack(pinned, replaced);
      return false;
    } finally {
      if (again) regranted(deviceId);
    }
  };

  const pin = (request: PairRequestParams): Promise<boolean> =>
    state.serialized(async () => {
      if (!live()) return false;
      const pairing = state.livePairing();
      if (
        pairing === null ||
        !listableName(request.name) ||
        request.proof === undefined ||
        !pairingProofMatches(
          request.proof,
          pairing.secret,
          session.handshake.transcriptHash,
        )
      )
        return false;
      const workspaceIds = [...pairing.workspaceIds];
      const release = hold();
      try {
        state.endPairing();
        return await pinSpent(request, workspaceIds);
      } finally {
        release();
      }
    });

  const peer = new RpcPeer(session, {
    onEvent: (): void => undefined,
    onRequest: async (method: string, params: unknown): Promise<unknown> => {
      if (!serving()) throw new Error('This connection has ended.');
      if (method === REMOTE_METHODS.hello) {
        HelloParamsSchema.parse(params);
        return relayHostHello(hostInfo);
      }
      if (method !== REMOTE_METHODS.pairRequest)
        throw new UnknownRemoteMethodError(method);
      if (requested) throw new Error('This connection already asked to pair.');
      requested = true;
      const request = PairRequestParamsSchema.parse(params);
      const approved = await pin(request).catch(() => false);
      const answer: PairRequestResult = {
        approved,
        name: hostInfo.name,
        platform: hostInfo.platform,
      };
      return answer;
    },
  });
  peer.onClose(() => {
    closed = true;
  });
  return peer;
}

function listableName(name: string): boolean {
  if (name.trim() === '') return false;
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

function samePin(
  device: CoreRemoteControlHostDevice,
  pinned: CoreRemoteControlHostDevice,
): boolean {
  return (
    device.deviceId === pinned.deviceId &&
    device.publicKey === pinned.publicKey &&
    device.pairedAt === pinned.pairedAt &&
    device.label === pinned.label &&
    device.workspaceIds.length === pinned.workspaceIds.length &&
    device.workspaceIds.every((id, index) => id === pinned.workspaceIds[index])
  );
}
