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
import { isDaemonAnnotationsWriter } from '@canopy/core-runtime/node/annotations/daemon-writer-row';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import {
  ANNOTATION_ERROR_CODES,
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
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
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
 * The writes follow the file_annotations row. While it names Electron main
 * (every build today) they run in process, as before. Where it names the
 * daemon, the window and main's own relay write on the daemon through main's
 * writer session, and every other caller is refused before anything is
 * written; nothing falls back to an in-process write.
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

/** Whether the daemon writes annotations on this host; no build's rows name it yet. */
function daemonOwnsAnnotations(): boolean {
  return isDaemonAnnotationsWriter(
    STORAGE_OWNERSHIP,
    hostPlatformOperatingSystem(),
  );
}

/** The daemon owns the store and this caller can't write through it. */
function daemonOwnedRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: ANNOTATION_ERROR_CODES.DAEMON_OWNED,
    message: 'Only the desktop app can change annotations.',
    details: { reason: 'DAEMON_OWNED' },
    retry: { kind: 'never' },
  });
}

/**
 * Whether a write goes to the daemon: only where the row names it, and only
 * for a routable caller; any other caller is refused there. The row is read
 * per call, so a flip needs no new adapter.
 */
function writesInDaemon(caller: CanopyCallerDescriptor | undefined): boolean {
  if (!daemonOwnsAnnotations()) return false;
  if (!isDaemonRoutableCaller(caller)) throw daemonOwnedRefusal();
  return true;
}

/** An annotation write on the daemon, through main's writer session; never in process. */
async function writeAnnotationsInDaemon<T>(
  ask: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw unwritten(error);
  }
  // The daemon would record its own spelling of each path.
  if (context.canonicalDataRoot !== getDataDir()) throw daemonOwnedRefusal();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:annotation-writes',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [ANNOTATION_GRANTS.write],
  };
  let session: ElectronDaemonClient;
  try {
    session = (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw unwritten(error);
  }
  try {
    return await ask(session);
  } catch (error) {
    // Once sent, a write may have committed: a closed session or an untyped
    // failure is never reported as unwritten, which a retry would duplicate.
    if (session.signal.aborted && !owner.signal.aborted)
      throw outcomeUnknown(error);
    if (error instanceof CanopyClientError)
      throw new CanopyOperationError(error.payload, error);
    throw error instanceof CanopyOperationError ? error : outcomeUnknown(error);
  }
}

/** A sent write whose answer was lost: the engine's own outcome-unknown shape. */
function outcomeUnknown(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      code: ANNOTATION_ERROR_CODES.OUTCOME_UNKNOWN,
      message:
        "This worktree's file comments may not have been saved. Reload them before trying again.",
      details: { reason: 'OUTCOME_UNKNOWN', effects: 'unknown' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

/** No daemon session to write through, so nothing was sent: a typed failure, never an in-process write. */
function unwritten(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'The annotation change could not be saved.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

/** The annotation handlers with the reads routed to the daemon where selected, and the writes where it owns them. */
export function withDaemonAnnotationReads(
  adapter: CoreAnnotationAdapter,
  roots: AnnotationRootsReader,
): CoreAnnotationAdapter {
  const inProcess = adapter.queries;
  const writes = adapter.instructions;
  return {
    instructions: {
      'core.annotation.document.save': async (params, context) =>
        writesInDaemon(context?.caller)
          ? writeAnnotationsInDaemon((client) =>
              client.instruction('core.annotation.document.save', params),
            )
          : writes['core.annotation.document.save'](params, context),
      'core.annotation.document.append': async (params, context) =>
        writesInDaemon(context?.caller)
          ? writeAnnotationsInDaemon((client) =>
              client.instruction('core.annotation.document.append', params),
            )
          : writes['core.annotation.document.append'](params, context),
      'core.annotation.document.dismiss': async (params, context) =>
        writesInDaemon(context?.caller)
          ? writeAnnotationsInDaemon((client) =>
              client.instruction('core.annotation.document.dismiss', params),
            )
          : writes['core.annotation.document.dismiss'](params, context),
      'core.annotation.thread.reply': async (params, context) =>
        writesInDaemon(context?.caller)
          ? writeAnnotationsInDaemon((client) =>
              client.instruction('core.annotation.thread.reply', params),
            )
          : writes['core.annotation.thread.reply'](params, context),
    },
    queries: {
      'core.annotation.document.get': (params, context) =>
        isDaemonRoutableCaller(context?.caller)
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
        isDaemonRoutableCaller(context?.caller)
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
        isDaemonRoutableCaller(context?.caller)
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
