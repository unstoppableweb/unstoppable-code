import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  createAnnotationPathProjection,
  type AnnotationFileRoot,
} from '@canopy/core-runtime/node/annotations';
import {
  ANNOTATION_GRANTS,
  AnnotationFileRefSchema,
  type AnnotationScope,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { CoreAnnotationAdapter } from '../canopy-runtime/core-annotation-adapter';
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
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getDataDir, isAppManagedChatWorkspace } from './paths';
import { getWorkspaceType } from './workspace-registry';

/**
 * Electron main's annotation document and thread reads on the daemon
 * (CAN-4735). On a selected host main asks the daemon on its own annotation
 * read session; the daemon reads the same state file under the same data
 * root. Only main's own local desktop caller is routed: a remote device's
 * bridge, the agent tools and every other principal read in process, so the
 * daemon never answers them under main's lease. A scope main resolves from its own registries (Bots and the other
 * app-managed chats, the standalone chat, an unregistered project), a data
 * root main spells differently, or a host file handle, which only the process
 * that issued it resolves, stays in process. So do a host that isn't
 * selected, a daemon latched or found unreachable (its host setup included),
 * a session that closes under the read, and a read refused for a lapsed
 * lease, a file the daemon doesn't know, or an operation an older daemon
 * doesn't serve. So does an answer naming a file main's own roots can't
 * resolve, since the caller decodes it with them. Any other refusal is the
 * answer.
 * The writes always run in process.
 */

/** Which hosts read annotations from the daemon. Windows stays in process. */
export const DAEMON_ANNOTATION_READS_PLATFORMS: Readonly<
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
export function selectDaemonAnnotationReads(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_ANNOTATION_READS_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

// shortcut: duplicated in #11905's route; hoist into desktop-ipc-caller.ts when both have landed.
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

/** A saved project's own scope; main resolves every other one in process. */
function isDaemonScope(scope: AnnotationScope): boolean {
  return (
    !isAppManagedChatWorkspace(scope.projectId) &&
    getWorkspaceType(scope.projectId) !== null
  );
}

// Host handles resolve only in the process that issued them. A false hit is
// safe: it only costs an in-process read. Comment text can't trip it, since
// inside a string value the match would be escaped as \"kind\":\"host\".
function hasHostHandle(value: unknown): boolean {
  return JSON.stringify(value).includes('"kind":"host"');
}

/** Main's file roots for a scope, as the caller's decoding reads them. */
type AnnotationRootsReader = (
  scope: AnnotationScope,
) => Promise<readonly AnnotationFileRoot[]>;

// shortcut: this re-reads the caller's briefly cached roots, so a refresh
// between the two reads can still give one call a transient empty read;
// upgrade by threading the decoder's root list through the handler context.
async function decodesInMain(
  scope: AnnotationScope,
  answer: unknown,
  roots: AnnotationRootsReader,
): Promise<boolean> {
  const projection = createAnnotationPathProjection(scope, await roots(scope));
  let decodes = true;
  JSON.stringify(answer, (_key, value: unknown) => {
    const ref = AnnotationFileRefSchema.safeParse(value);
    if (decodes && ref.success && ref.data.kind === 'root') {
      try {
        projection.resolveFile(ref.data);
      } catch {
        decodes = false;
      }
    }
    return value;
  });
  return decodes;
}

const owner = new AbortController();
const IN_PROCESS = Symbol('in process');

async function askDaemon<T>(
  ask: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T | typeof IN_PROCESS> {
  getElectronDaemonHealth().setConsumerEnabled('annotation_reads', true);
  const dataDir = getDataDir();
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  // The state file records main's spelling of each path.
  if (context.canonicalDataRoot !== dataDir) return IN_PROCESS;
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:annotation-reads',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [ANNOTATION_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  let answer: T;
  try {
    answer = await ask(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
  return hasHostHandle(answer) ? IN_PROCESS : answer;
}

/** A lapsed lease, a file this daemon issued no handle for, or an older daemon without the operation. */
function readsInProcess(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' || payload?.kind === 'capability_unavailable'
  );
}

/** An annotation read: the daemon's answer where selected, else `inProcess`. */
export async function readAnnotationsInDaemon<T>(
  scope: AnnotationScope,
  params: unknown,
  ask: (client: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  roots: AnnotationRootsReader,
): Promise<T> {
  if (
    !isDaemonScope(scope) ||
    hasHostHandle(params) ||
    !selectDaemonAnnotationReads()
  )
    return inProcess();
  let answer: T | typeof IN_PROCESS;
  try {
    answer = await askDaemon(ask);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('annotation_reads', reason);
      return inProcess();
    }
    if (readsInProcess(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  return answer === IN_PROCESS || !(await decodesInMain(scope, answer, roots))
    ? inProcess()
    : answer;
}

/** The annotation handlers with the three reads routed to the daemon where selected. */
export function withDaemonAnnotationReads(
  adapter: CoreAnnotationAdapter,
  roots: AnnotationRootsReader,
): CoreAnnotationAdapter {
  const inProcess = adapter.queries;
  return {
    ...adapter,
    queries: {
      'core.annotation.document.get': (params, context) =>
        isLocalDesktopCaller(context?.caller)
          ? readAnnotationsInDaemon(
              params.scope,
              params,
              (client) => client.query('core.annotation.document.get', params),
              async () =>
                inProcess['core.annotation.document.get'](params, context),
              roots,
            )
          : inProcess['core.annotation.document.get'](params, context),
      'core.annotation.thread.get': (params, context) =>
        isLocalDesktopCaller(context?.caller)
          ? readAnnotationsInDaemon(
              params.scope,
              params,
              (client) => client.query('core.annotation.thread.get', params),
              async () =>
                inProcess['core.annotation.thread.get'](params, context),
              roots,
            )
          : inProcess['core.annotation.thread.get'](params, context),
      'core.annotation.thread.list': (params, context) =>
        isLocalDesktopCaller(context?.caller)
          ? readAnnotationsInDaemon(
              params.scope,
              params,
              (client) => client.query('core.annotation.thread.list', params),
              async () =>
                inProcess['core.annotation.thread.list'](params, context),
              roots,
            )
          : inProcess['core.annotation.thread.list'](params, context),
    },
  };
}
