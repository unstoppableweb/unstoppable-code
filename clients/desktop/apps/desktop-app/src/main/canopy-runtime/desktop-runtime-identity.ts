import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

export const LOCAL_DESKTOP_AUTHORITY_ID = 'local-desktop';
export const DESKTOP_MAIN_PREFERENCES_CLIENT_INSTANCE_ID =
  'desktop-main-preferences';
export const DESKTOP_MAIN_WINDOW_PREFERENCES_CLIENT_INSTANCE_ID =
  'desktop-main-preferences:window';

export function desktopChatReader(feature: string): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `desktop-main:${feature}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.read'],
  };
}
