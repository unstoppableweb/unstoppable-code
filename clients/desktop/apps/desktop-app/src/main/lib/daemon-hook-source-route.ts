import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import type { CoreInitiatedWorkSourceHandlers } from '@canopy/core-runtime/node/initiated-work/hook-sources';
import {
  CORE_INITIATED_WORK_SOURCE_GRANTS,
  type CanopyCallerDescriptor,
  type CoreInitiatedWorkSourceGetParams,
  type CoreInitiatedWorkSourceGetResult,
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
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { logMainProcessWarn } from './main-process-logging';
import { isStoredHookAction } from './workspace-persistence';

/**
 * Electron main's hook source get on the daemon (CAN-9076). On a selected
 * host main asks the daemon on its own hook source read session; the daemon
 * layers the same manifest and canopy.json files under the same data root.
 * Only main's own windows are routed: a remote device's bridge, an agent
 * action and main's own readers read in process (CAN-8983), as does a host
 * that isn't selected. On a selected host a daemon latched or found
 * unreachable (its host setup included), a session that closes under the
 * read, or a read refused for a lapsed lease fails closed as `unavailable`
 * and reads nothing in process (CAN-9913 PR 7.11d). A read the daemon failed
 * without a typed refusal reads in process: main's read then answers with the
 * host's own error, as the legacy callers show it. An answer main can't read
 * back as stored hook actions means the daemon's and main's normalizers
 * disagree, a bug, and is read in process too. Every fallback is logged with
 * its reason and code only. A refused target is the answer. The list stays
 * in process.
 */

/** Which hosts read hook sources from the daemon. macOS, Linux and Windows. */
export const DAEMON_HOOK_SOURCE_READ_PLATFORMS: Readonly<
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

/** Reads only local state: whether this host is selected. */
export function selectDaemonHookSourceRead(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_HOOK_SOURCE_READ_PLATFORMS[platform] === true
  );
}

/** A selected read the daemon can't serve now; nothing runs in process. */
function hookSourceUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

const owner = new AbortController();

async function getOnSession(
  params: CoreInitiatedWorkSourceGetParams,
): Promise<CoreInitiatedWorkSourceGetResult> {
  getElectronDaemonHealth().setConsumerEnabled('hook_source_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:hook-source-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_INITIATED_WORK_SOURCE_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await session.query('core.initiatedWork.source.get', params);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

// Main's window projections read the layers back as stored hook actions.
function isHostReadable(result: CoreInitiatedWorkSourceGetResult): boolean {
  return result.layers.every(
    (layer) =>
      layer.actions === null || layer.actions.every(isStoredHookAction),
  );
}

function refusalOf(error: unknown): { kind: string; code: string } | undefined {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload && { kind: payload.kind, code: payload.code ?? payload.kind };
}

/** Never the refusal's message, which can carry a path. */
function logFallback(reason: string, code?: string): void {
  logMainProcessWarn(
    '[hook-source-reads] read in process',
    code === undefined ? { reason } : { reason, code },
  );
}

/** As `logFallback`, for a selected read that fails closed. */
function logUnavailable(reason: string, code?: string): void {
  logMainProcessWarn(
    '[hook-source-reads] unavailable',
    code === undefined ? { reason } : { reason, code },
  );
}

/** A bug signal: the daemon normalized an action main's guard rejects. */
function logNormalizerMismatch(): void {
  logMainProcessWarn(
    '[hook-source-reads] daemon and main normalizers disagree; read in process',
    { reason: 'normalizer_mismatch' },
  );
}

/** A target's hook source layers: the daemon's answer on a selected host, else `inProcess`. */
export async function getHookSourceInDaemon(
  params: CoreInitiatedWorkSourceGetParams,
  inProcess: () => Promise<CoreInitiatedWorkSourceGetResult>,
): Promise<CoreInitiatedWorkSourceGetResult> {
  if (!selectDaemonHookSourceRead()) return inProcess();
  if (getElectronDaemonHealth().isLatched()) {
    logUnavailable('latched');
    throw hookSourceUnavailable();
  }
  let result: CoreInitiatedWorkSourceGetResult;
  try {
    result = await getOnSession(params);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('hook_source_reads', reason);
      logUnavailable(reason);
      throw hookSourceUnavailable();
    }
    const refusal = refusalOf(error);
    // The read never answers not_found, so one means the session's lease
    // was gone when the daemon took the read: the same request can be
    // retried. An internal failure carries a fixed message, so main's read
    // answers with the host's own error.
    if (refusal?.kind === 'not_found') {
      logUnavailable('lease_lapsed', refusal.code);
      throw hookSourceUnavailable();
    }
    if (refusal?.kind === 'internal') {
      logFallback('untyped_failure', refusal.code);
      return inProcess();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (isHostReadable(result)) return result;
  logNormalizerMismatch();
  return inProcess();
}

/** The source handlers with a window's get routed to the daemon where selected. */
export function withDaemonHookSourceRead(
  handlers: CoreInitiatedWorkSourceHandlers,
): CoreInitiatedWorkSourceHandlers {
  const inProcess = handlers.queries['core.initiatedWork.source.get'];
  return {
    ...handlers,
    queries: {
      ...handlers.queries,
      'core.initiatedWork.source.get': (params, context) =>
        isDaemonRoutableCaller(context?.caller)
          ? getHookSourceInDaemon(params, async () =>
              inProcess(params, context),
            )
          : inProcess(params, context),
    },
  };
}
