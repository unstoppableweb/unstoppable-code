import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  AUTOMATION_GRANTS,
  type CanopyCallerDescriptor,
  type CoreAutomationRunListParams,
  type CoreAutomationRunListResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/*
 * Electron main's `core.automation.run.list` on the daemon (CAN-9910 S8).
 * Serves `automations:list-runs` from core-daemon over the shared JSONL run
 * archive while AutomationsService continues appending in Electron main.
 */

export const DAEMON_AUTOMATION_RUN_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonAutomationRunRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_AUTOMATION_RUN_READ_PLATFORMS[platform] === true
  );
}

const owner = new AbortController();

async function onSession<T>(
  read: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  if (!selectDaemonAutomationRunRead()) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Automation run read daemon route is not selected on this host.',
      retry: { kind: 'never' },
    });
  }
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:automation-runs',
    authorityId,
    interfaceKind: 'desktop',
    grants: [AUTOMATION_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await read(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

export async function listAutomationRunsInDaemon(
  params: Omit<CoreAutomationRunListParams, '_meta'>,
): Promise<CoreAutomationRunListResult> {
  try {
    return await onSession((session) =>
      session.query('core.automation.run.list', params),
    );
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      // A lost connection is already tracked by the lease's restart attempt.
      if (reason !== 'connection_lost') {
        getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
      }
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'The background service is unavailable for automation runs.',
        retry: { kind: 'same_request', delayMs: 250 },
      });
    }
    if (
      (error instanceof CanopyClientError ||
        error instanceof CanopyOperationError) &&
      error.payload.kind === 'permission_denied'
    ) {
      // An attached desktop may lack the spawning desktop's proven-peer grants.
      // Keep the refusal closed and expose an unavailable host capability.
      throw new CanopyOperationError(
        {
          kind: 'capability_unavailable',
          message:
            'Automation run reads are unavailable to this desktop session.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (error instanceof CanopyClientError) {
      throw new CanopyOperationError(error.payload, error);
    }
    throw error;
  }
}
