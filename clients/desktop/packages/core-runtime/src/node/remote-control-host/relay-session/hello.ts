import type { DevicePlatform } from '@canopy/protocol/device-relay';
import {
  REMOTE_PROTOCOL_VERSION,
  type HelloParams,
  type HelloResult,
} from '@canopy/protocol/remote-control';

export interface RelayHostInfo {
  readonly name: string;
  readonly platform: DevicePlatform;
  readonly appVersion: string;
}

export function relayHostHello(info: RelayHostInfo): HelloResult {
  return {
    name: info.name,
    platform: info.platform,
    appVersion: info.appVersion,
    version: {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: info.appVersion,
    },
    features: {
      controllerProfiles: true,
      pairingProof: true,
      hostedDelegation: false,
    },
  };
}

export type RelayHelloDecision =
  | { readonly outcome: 'compatible' | 'incompatible' }
  | { readonly outcome: 'refused'; readonly reason: string };

export function negotiateRelayHello(params: HelloParams): RelayHelloDecision {
  const { controller, version } = params;
  if (controller !== undefined && controller.kind !== 'browser')
    return {
      outcome: 'refused',
      reason: 'The controller profile does not match this device.',
    };
  if (controller?.mode !== undefined)
    return {
      outcome: 'refused',
      reason: 'Only a desktop controller may name a mode.',
    };
  if (version.protocolVersion === REMOTE_PROTOCOL_VERSION)
    return { outcome: 'compatible' };
  return controller !== undefined &&
    controller.minVersion <= REMOTE_PROTOCOL_VERSION &&
    controller.minVersion <= version.protocolVersion
    ? { outcome: 'compatible' }
    : { outcome: 'incompatible' };
}
