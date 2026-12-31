import {
  VOICE_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

const VOICE_CALLER_GRANTS: CanopyCallerDescriptor['grants'] = [
  VOICE_GRANTS.read,
  VOICE_GRANTS.write,
  'core.chat.write',
];

export function voiceModeCaller(): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: 'voice-mode',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [...VOICE_CALLER_GRANTS],
  };
}

export function phoneCallCaller(owner: {
  readonly controllerDeviceId: string;
  readonly bridgeId: number;
}): CanopyCallerDescriptor {
  return remoteBridgeCaller(owner, VOICE_CALLER_GRANTS);
}
