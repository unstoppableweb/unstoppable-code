import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

export const LOCAL_DESKTOP_AUTHORITY_ID = 'local-desktop';
export const DESKTOP_MAIN_PREFERENCES_CLIENT_INSTANCE_ID =
  'desktop-main-preferences';
/**
 * Main's preferences reads for one of this computer's own windows, never a
 * Remote Control bridge (CAN-9913 PR 7.11n); they fail closed on an outage.
 */
export const DESKTOP_MAIN_WINDOW_PREFERENCES_CLIENT_INSTANCE_ID =
  'desktop-main-preferences:window';

/** A desktop main feature that only reads chat state, as the local user. */
export function desktopChatReader(feature: string): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `desktop-main:${feature}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.read'],
  };
}
