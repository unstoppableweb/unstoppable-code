import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';
import type { DesktopInterfaceLeases } from './desktop-interface-leases';

export const REMOTE_SURFACE_INTERFACE_TOOLS: Readonly<
  Record<RemoteSurface, readonly InterfaceToolName[]>
> = {
  main: ['ui.app_advisor.present', 'ui.get_current_ui_state', 'ui.show_files'],
  'app-advisor': ['ui.app_advisor.show_files'],
};

type RemoteLeaseHost = Pick<DesktopInterfaceLeases, 'openRemote' | 'end'>;

let host: RemoteLeaseHost | null = null;

export function setRemoteInterfaceLeaseHost(
  next: RemoteLeaseHost | null,
): void {
  host = next;
}

export function openRemoteInterfaceLease(input: {
  webContentsId: number;
  surface: RemoteSurface;
  controllerDeviceId: string;
}): boolean {
  if (!host) return false;
  try {
    host.openRemote({
      ...input,
      tools: REMOTE_SURFACE_INTERFACE_TOOLS[input.surface],
    });
    return true;
  } catch {
    return false;
  }
}

export function endRemoteInterfaceLease(webContentsId: number): void {
  host?.end(webContentsId);
}
