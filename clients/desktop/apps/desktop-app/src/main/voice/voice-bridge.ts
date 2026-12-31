import { randomUUID } from 'node:crypto';
import type {
  CanopyCallerDescriptor,
  VoiceBridgeIdentity,
  WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import { canopyPermissionDeniedError } from '@canopy/core-runtime/runtime/errors';
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  remoteBridgeCommitGuard,
  remoteBridgeIsFullControl,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { remoteBridgeSenderLabel } from '../remote-control/host/remote-sender-label';
import { pairingAnswer } from '../canopy-runtime/daemon-chat-main-hosted-offer-wire';

const ownerInstance = randomUUID();

let controllerPairing: ((deviceId: string) => boolean | undefined) | undefined;

let remoteControlOff: (() => boolean) | undefined;

let agentPairing: ((connectionId: string) => boolean | undefined) | undefined;

export function setVoiceControllerPairing(
  resolve: typeof controllerPairing,
  isOff?: typeof remoteControlOff,
  ofAgent?: typeof agentPairing,
): void {
  controllerPairing = resolve;
  remoteControlOff = isOff;
  agentPairing = ofAgent;
}

export function agentPairingHolds(connectionId: string): boolean {
  return agentPairing?.(connectionId) === true;
}

export type PairingState =
  | { readonly state: 'paired'; readonly senderLabel?: string }
  | { readonly state: 'revoked' }
  | { readonly state: 'other_run' }
  | { readonly state: 'not_allowed' };

const sessionPairings = new Map<
  number,
  { readonly session: string; readonly canCommit: () => boolean }
>();
let lastSessionPairing = 0;

export function holdSessionPairing(
  session: string,
  canCommit: () => boolean,
): { readonly bridge: VoiceBridgeIdentity; readonly dispose: () => void } {
  lastSessionPairing += 1;
  const bridgeId = lastSessionPairing;
  sessionPairings.set(bridgeId, { session, canCommit });
  return {
    bridge: { controllerDeviceId: session, bridgeId, ownerInstance },
    dispose: () => void sessionPairings.delete(bridgeId),
  };
}

export function pairingStateOf(identity: VoiceBridgeIdentity): PairingState {
  const { controllerDeviceId } = identity;
  if (identity.ownerInstance === controllerDeviceId) {
    const paired = agentPairing?.(controllerDeviceId);
    if (paired === undefined) return { state: 'other_run' };
    return { state: paired ? 'paired' : 'revoked' };
  }
  if (controllerPairing?.(controllerDeviceId) === false)
    return { state: 'revoked' };
  if (identity.ownerInstance !== ownerInstance) return { state: 'other_run' };
  const held = sessionPairings.get(identity.bridgeId);
  if (held?.session === identity.controllerDeviceId)
    return { state: held.canCommit() ? 'paired' : 'revoked' };
  const bridge = { id: identity.bridgeId };
  if (resolveRemoteBridgeSender(bridge) !== controllerDeviceId)
    return { state: remoteControlOff?.() === true ? 'revoked' : 'other_run' };
  let allowed: boolean | undefined;
  try {
    allowed = remoteBridgeCommitGuard(bridge)?.();
  } catch {
    return { state: 'not_allowed' };
  }
  if (allowed !== true) return { state: 'revoked' };
  const senderLabel = remoteBridgeSenderLabel(bridge);
  return { state: 'paired', ...(senderLabel && { senderLabel }) };
}

function isDevicePaired(deviceId: string): boolean {
  return (
    controllerPairing?.(deviceId) === true && remoteControlOff?.() === false
  );
}

export function checkVoicePairing(
  identity: VoiceBridgeIdentity,
  {
    fullWindow,
    device,
  }: {
    readonly fullWindow?: true | undefined;
    readonly device?: boolean;
  } = {},
): Extract<WorkerAgentHostResult, { status: 'voice.pairing' }> {
  const pairing = pairingStateOf(identity);
  if (pairing.state !== 'paired')
    return {
      ...pairingAnswer(pairing.state),
      ...(pairing.state === 'other_run' && {
        connectionUnknown: true as const,
        ...(device &&
          isDevicePaired(identity.controllerDeviceId) && {
            devicePaired: true as const,
          }),
      }),
    };
  const { senderLabel } = pairing;
  const bridge = { id: identity.bridgeId };
  return {
    status: 'voice.pairing',
    paired: true,
    ...(fullWindow &&
      resolveRemoteBridgeSender(bridge) === identity.controllerDeviceId &&
      remoteBridgeIsFullControl(bridge) && { fullWindow }),
    ...(senderLabel && { senderLabel }),
  };
}

export function voiceBridgeFor(
  caller: CanopyCallerDescriptor,
): VoiceBridgeIdentity | undefined {
  const denied = canopyPermissionDeniedError(
    'This caller cannot use voice mode.',
  );
  if (
    caller.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID ||
    caller.interfaceKind !== 'desktop' ||
    !caller.grants.includes('core.chat.write')
  )
    throw denied;
  const remote = remoteBridgeOfCaller(caller);
  if (!remote) {
    if (
      caller.principalId !== 'local-desktop-user' ||
      caller.clientInstanceId !== 'voice-mode'
    )
      throw denied;
    return undefined;
  }
  if (remote.bridgeId === null) throw denied;
  const bridge = {
    controllerDeviceId: remote.controllerDeviceId,
    bridgeId: remote.bridgeId,
    ownerInstance,
  };
  if (!checkVoicePairing(bridge).paired) throw denied;
  return bridge;
}
