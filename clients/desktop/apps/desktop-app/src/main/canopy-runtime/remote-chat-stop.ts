import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

export const REMOTE_STOP_REVOKED_REASON = 'This session is no longer paired.';
export const REMOTE_STOP_GRANT_REASON = "This caller can't stop this chat.";

export const REMOTE_STOP_CALLER: CanopyCallerDescriptor =
  Object.freeze<CanopyCallerDescriptor>({
    principalId: 'local-desktop-user',
    clientInstanceId: 'desktop-main:remote-stop',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.write'],
  });

export function remoteStopCaller(
  caller: CanopyCallerDescriptor | undefined,
  canCommit: (() => boolean) | undefined,
): CanopyCallerDescriptor | undefined {
  if (caller === undefined || remoteBridgeOfCaller(caller) === null)
    return caller;
  if (!caller.grants.includes('core.chat.write'))
    throw new Error(REMOTE_STOP_GRANT_REASON);
  if (canCommit?.() !== true) throw new Error(REMOTE_STOP_REVOKED_REASON);
  return REMOTE_STOP_CALLER;
}

export function oneWindowSkipsDaemonStop(
  oneWindow: boolean,
  expectedUserMessageId: string | undefined,
): boolean {
  return oneWindow && expectedUserMessageId === undefined;
}
