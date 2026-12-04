import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { CoreWorkspaceInstructionsHandlers } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import {
  CORE_WORKSPACE_INSTRUCTIONS_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceInstructionsGetResult,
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
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

/**
 * Electron main's workspace instructions read on the daemon (CAN-8801). On a
 * selected host main asks the daemon on its own instructions read session;
 * the daemon resolves the same file under the same data root. Only main's
 * own local desktop caller is routed: a remote device's bridge and every
 * other principal read in process, so the daemon never answers them under
 * main's lease (CAN-8408). A host that isn't selected, a daemon latched or
 * found unreachable (its host setup included), a session that closes under
 * the read, or a read refused for a lapsed lease, reads in process. Any other
 * refusal is the answer. The update always runs in process.
 */

/** Which hosts read workspace instructions from the daemon. Windows stays in process. */
export const DAEMON_WORKSPACE_INSTRUCTIONS_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: false,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
export function selectDaemonWorkspaceInstructionsRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_WORKSPACE_INSTRUCTIONS_READ_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

// shortcut: duplicated in #11894's route; hoist into desktop-ipc-caller.ts when both have landed.
/** Main's own local desktop caller; never by interfaceKind, which remote devices share. */
function isLocalDesktopCaller(
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  if (caller === undefined) return false;
  // Defence in depth: the principal check below already refuses a bridge.
  if (remoteBridgeOfCaller(caller) !== null) return false;
  return (
    caller.principalId === 'local-desktop-user' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID
  );
}

const owner = new AbortController();

async function getOnSession(
  workspaceId: string,
): Promise<CoreWorkspaceInstructionsGetResult> {
  getElectronDaemonHealth().setConsumerEnabled(
    'workspace_instruction_reads',
    true,
  );
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:workspace-instruction-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_WORKSPACE_INSTRUCTIONS_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await session.query('core.workspace.instructions.get', {
      workspaceId,
    });
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function isNotFound(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found';
}

/** A workspace's instructions: the daemon's answer on a selected host, else `inProcess`. */
export async function readWorkspaceInstructionsInDaemon(
  workspaceId: string,
  inProcess: () => Promise<CoreWorkspaceInstructionsGetResult>,
): Promise<CoreWorkspaceInstructionsGetResult> {
  if (!selectDaemonWorkspaceInstructionsRead()) return inProcess();
  try {
    return await getOnSession(workspaceId);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback(
        'workspace_instruction_reads',
        reason,
      );
      return inProcess();
    }
    // The read never answers not_found, so one means the session's lease
    // was gone when the daemon took the read.
    if (isNotFound(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** The instructions handlers with the local desktop caller's read routed to the daemon where selected. */
export function withDaemonWorkspaceInstructionsRead(
  handlers: CoreWorkspaceInstructionsHandlers,
): CoreWorkspaceInstructionsHandlers {
  const inProcess = handlers.queries['core.workspace.instructions.get'];
  return {
    ...handlers,
    queries: {
      'core.workspace.instructions.get': (params, context) =>
        isLocalDesktopCaller(context?.caller)
          ? readWorkspaceInstructionsInDaemon(params.workspaceId, async () =>
              inProcess(params, context),
            )
          : inProcess(params, context),
    },
  };
}
