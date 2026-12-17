import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createDaemonHookSettingsRoute,
  registerDaemonHookSettingsRoute,
  type DaemonHookSettingsClient,
} from '../lib/daemon-hook-settings-route';
import { captureBackgroundExecutionContext } from '../services/background-execution-context';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';

const owner = new AbortController();
const routedSaves = new Set<Promise<unknown>>();

function track(pending: Promise<unknown>): void {
  routedSaves.add(pending);
  const forget = (): void => {
    routedSaves.delete(pending);
  };
  pending.then(forget, forget);
}

/** Main's own session: this app's proven peer, never a window. */
async function session(): Promise<DaemonHookSettingsClient> {
  getElectronDaemonHealth().setConsumerEnabled('workspace_hook_settings', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:workspace-hook-settings',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.workspace.write', 'core.workspace.hooks.write'],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Registers the production hook settings route (CAN-4413, CAN-9913): macOS,
 * Linux and Windows send the local window's own hook saves to the daemon and
 * fail closed on pre-send daemon outages. Registering makes no contact.
 */
export function registerDesktopDaemonHookSettingsRoute(): () => void {
  return registerDaemonHookSettingsRoute(
    createDaemonHookSettingsRoute({
      reachable: () => !getElectronDaemonHealth().isLatched(),
      session,
      unreachableReason: daemonUnreachableReason,
      onFallback: (reason) =>
        getElectronDaemonHealth().noteFallback(
          'workspace_hook_settings',
          reason,
        ),
      captureExecutionContext: () => captureBackgroundExecutionContext(),
      track,
      failClosed: true,
    }),
  );
}

/** Waits for the routed hook saves still in flight, before sessions close. */
export function settleDaemonHookSettingsSaves(): Promise<unknown> {
  return Promise.allSettled([...routedSaves]);
}
