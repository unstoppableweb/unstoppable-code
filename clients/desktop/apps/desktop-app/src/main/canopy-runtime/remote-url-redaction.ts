import {
  gitRemoteEndpoint,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

const LOCAL_WINDOW_INSTANCE_PREFIX = 'electron-web-contents:';

export function isLocalDesktopWindowCaller(
  caller: CanopyCallerDescriptor,
): boolean {
  return (
    caller.principalId === 'local-desktop-user' &&
    caller.interfaceKind === 'desktop' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    caller.clientInstanceId.startsWith(LOCAL_WINDOW_INSTANCE_PREFIX)
  );
}

export function remoteUrlForCaller(
  caller: CanopyCallerDescriptor,
  remoteUrl: string | null,
): string | null {
  if (remoteUrl === null || isLocalDesktopWindowCaller(caller))
    return remoteUrl;
  const endpoint = gitRemoteEndpoint(remoteUrl.trim());
  return endpoint.kind === 'network' ? endpoint.url : null;
}
