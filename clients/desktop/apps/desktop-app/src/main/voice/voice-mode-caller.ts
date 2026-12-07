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

/**
 * The caller this computer's voice mode runs `core.voice.*` as: its person,
 * in one of its own windows (`voice-call:local` is never tunneled). A
 * handoff is sent to the chat as this same caller (CAN-8638), so it holds
 * chat write too; the chat command path checks it like a typed send.
 */
export function voiceModeCaller(): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: 'voice-mode',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [...VOICE_CALLER_GRANTS],
  };
}

/**
 * The caller a paired phone's call runs `core.voice.*` as (CAN-8781), and
 * web Remote Control's voice mode too (CAN-8620): the controller's own
 * principal on the bridge that started the call, as the bridge attributes
 * its other calls. Its chat reads, handoffs and voice
 * turns go through only while that bridge holds its pairing.
 */
export function phoneCallCaller(owner: {
  readonly controllerDeviceId: string;
  readonly bridgeId: number;
}): CanopyCallerDescriptor {
  return remoteBridgeCaller(owner, VOICE_CALLER_GRANTS);
}
