import {
  VOICE_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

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
    grants: [VOICE_GRANTS.read, VOICE_GRANTS.write, 'core.chat.write'],
  };
}
