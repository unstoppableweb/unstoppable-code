import { IPC_REMOTE_DISPOSITIONS } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import type { ScriptDevServerOpenTarget } from '@canopy/desktop-shared/scripts';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

export function isInAppBrowserAvailable(): boolean {
  if (readRemoteControlContext().mode !== 'remote') {
    return true;
  }
  return IPC_REMOTE_DISPOSITIONS.browserCreate === 'tunnel';
}

export function isExternalBrowserOpenAvailable(): boolean {
  if (readRemoteControlContext().mode !== 'remote') {
    return true;
  }
  return IPC_REMOTE_DISPOSITIONS.browserOpenExternal === 'tunnel';
}

export function isBrowserOpenTargetAvailable(
  target: ScriptDevServerOpenTarget,
): boolean {
  return target === 'external'
    ? isExternalBrowserOpenAvailable()
    : isInAppBrowserAvailable();
}
