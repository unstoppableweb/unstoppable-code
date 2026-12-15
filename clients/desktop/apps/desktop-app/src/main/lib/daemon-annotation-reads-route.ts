import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
} from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  createAnnotationPathProjection,
  type AnnotationFileRoot,
} from '@canopy/core-runtime/node/annotations';
import {
  isDaemonAnnotationScope,
  isDaemonAnnotationsWriter,
  readIndexedProjects,
} from '@canopy/core-runtime/node/annotations/daemon-writer-row';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import {
  ANNOTATION_ERROR_CODES,
  ANNOTATION_GRANTS,
  AnnotationFileRefSchema,
  type AnnotationEntityPath,
  type AnnotationFileRef,
  type AnnotationScope,
  type CanopyCallerDescriptor,
  type CanopyQueryResult,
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
import { logMainProcessWarn } from './main-process-logging';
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
 * daemon, every caller main admits with the write grant (the windows, the
 * agent comment tools, an agent action, a remote device's bridge) writes on
 * the daemon through main's writer session; nothing falls back to an
 * in-process write.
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

/**
 * A saved project's own scope; main resolves every other one in process.
 * Reads, writes and main's own write gate all ask this, and the owner flip
 * skips the state files it rejects, so each file keeps one writer.
 */
export async function isDaemonScope(
  scope: AnnotationScope,
  // A write fails closed to the daemon; a read stays with main, which owns
  // every store until the rows name the daemon.
  access: 'write' | 'read' = 'write',
): Promise<boolean> {
  const id = scope.projectId;
  // A Bot's and the app's own scopes first: never the daemon's, never a disk read.
  if (isAppManagedChatWorkspace(id) || !isDaemonAnnotationScope(id, true))
    return false;
  if (getWorkspaceType(id) !== null) return true;
  // Before the turn-on main owns every store: a read it can't place stays here.
  if (access === 'read' && !daemonOwnsAnnotations()) return false;
  // Main's list may predate a project another client saved. An index that
  // is unreadable, or has a row that may be this one's, sends a write to the
  // daemon, whose refusal beats an unadmitted caller.
  const placed = (await readIndexedProjects(getDataDir()))?.(id);
  if (placed === 'served') return true;
  return placed !== 'unlisted' && access === 'write';
}

// Host handles resolve only in the process that issued them. A false hit is
// safe: it only costs an in-process read. Comment text can't trip it, since
// inside a string value the match would be escaped as \"kind\":\"host\".
function hasHostHandle(value: unknown): boolean {
  return JSON.stringify(value).includes('"kind":"host"');
}

/** The file refs a write carries where the daemon resolves them. */
interface WriteFileRefs {
  readonly file?: AnnotationFileRef;
  readonly annotations?: readonly { readonly filePath: AnnotationEntityPath }[];
  readonly commentThreads?: readonly {
    readonly anchor: { readonly filePath?: AnnotationEntityPath };
  }[];
}

/**
 * Whether a write names a host file in a ref the daemon resolves (a request's
 * or document's file, an annotation's and a thread anchor's file path). A
 * false hit refuses the write for good, so other fields, kept verbatim, are
 * never matched.
 */
function writesHostFile(
  params: WriteFileRefs & { readonly document?: WriteFileRefs },
): boolean {
  return [params, params.document].some(
    (refs) =>
      refs !== undefined &&
      [
        refs.file,
        ...(refs.annotations ?? []).map(({ filePath }) => filePath),
        ...(refs.commentThreads ?? []).map(({ anchor }) => anchor.filePath),
      ].some((ref) => typeof ref === 'object' && ref.kind === 'host'),
  );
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
    hasHostHandle(params) ||
    !selectDaemonAnnotationReads() ||
    !(await isDaemonScope(scope, 'read'))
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

/** Whether the daemon writes annotations on this host: outside Windows since the turn-on. */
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
 * The daemon owns this scope's state file, and the write names a host file
 * handle only main resolves: refused before anything is sent.
 */
function hostFileRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: ANNOTATION_ERROR_CODES.HOST_FILE,
    message:
      "Comments on a file outside the project's folders can't be changed.",
    details: { reason: 'HOST_FILE' },
    retry: { kind: 'never' },
  });
}

/**
 * Whether a write goes to the daemon: only where the row names it and the
 * daemon serves the scope (as for reads). Every caller main admits goes
 * there: the windows, the agent comment tools, an agent action and a remote
 * device's bridge. Main has already checked each caller's own scope (its
 * session or bridge) and its write grant (the dispatcher). The row is read
 * per call, so a flip needs no new adapter.
 */
async function writesInDaemon(
  params: { readonly scope: AnnotationScope } & WriteFileRefs & {
      readonly document?: WriteFileRefs;
    },
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  if (!daemonOwnsAnnotations() || !(await isDaemonScope(params.scope)))
    return false;
  if (caller === undefined) throw daemonOwnedRefusal();
  // The write is sent under main's writer session, which holds more than the
  // caller, so the caller's own grant is checked again here.
  if (!caller.grants.includes(ANNOTATION_GRANTS.write))
    throw canopyPermissionDeniedError();
  if (writesHostFile(params)) throw hostFileRefusal();
  return true;
}

let aliasedRootLogged = false;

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
  // The daemon would record its own spelling of each path, and stored paths
  // are absolute, so one state file would mix two spellings (known limit).
  if (context.canonicalDataRoot !== getDataDir()) {
    if (!aliasedRootLogged) {
      aliasedRootLogged = true;
      logMainProcessWarn(
        'Annotation writes refused: data root reached through an alias',
      );
    }
    throw daemonOwnedRefusal();
  }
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
  // The daemon's host handles resolve only in the daemon, so after a routed
  // write whose answer carries them, main reads the saved document itself.
  // The daemon has acknowledged the write: a failed read is outcome-unknown,
  // never not-found, or a retry would repeat the write.
  const savedInMain = async (
    scope: AnnotationScope,
    context: CanopyHandlerContext,
    file: () => Promise<AnnotationFileRef>,
  ): Promise<CanopyQueryResult<'core.annotation.document.get'>> => {
    try {
      return await inProcess['core.annotation.document.get'](
        { scope, file: await file() },
        context,
      );
    } catch (error) {
      throw outcomeUnknown(error);
    }
  };
  return {
    instructions: {
      'core.annotation.document.save': async (params, context) => {
        if (!(await writesInDaemon(params, context?.caller)))
          return writes['core.annotation.document.save'](params, context);
        const saved = await writeAnnotationsInDaemon((client) =>
          client.instruction('core.annotation.document.save', params),
        );
        return hasHostHandle(saved)
          ? savedInMain(params.scope, context, () =>
              Promise.resolve(saved.document.file),
            )
          : saved;
      },
      'core.annotation.document.append': async (params, context) => {
        if (!(await writesInDaemon(params, context?.caller)))
          return writes['core.annotation.document.append'](params, context);
        const saved = await writeAnnotationsInDaemon((client) =>
          client.instruction('core.annotation.document.append', params),
        );
        return hasHostHandle(saved)
          ? savedInMain(params.scope, context, () =>
              Promise.resolve(saved.document.file),
            )
          : saved;
      },
      'core.annotation.document.dismiss': async (params, context) => {
        if (!(await writesInDaemon(params, context?.caller)))
          return writes['core.annotation.document.dismiss'](params, context);
        const saved = await writeAnnotationsInDaemon((client) =>
          client.instruction('core.annotation.document.dismiss', params),
        );
        return hasHostHandle(saved)
          ? savedInMain(params.scope, context, () =>
              Promise.resolve(saved.document.file),
            )
          : saved;
      },
      'core.annotation.thread.reply': async (params, context) => {
        if (!(await writesInDaemon(params, context?.caller)))
          return writes['core.annotation.thread.reply'](params, context);
        const saved = await writeAnnotationsInDaemon((client) =>
          client.instruction('core.annotation.thread.reply', params),
        );
        if (!hasHostHandle(saved)) return saved;
        // A reply may name an out-of-folder thread, whose file only main's
        // own read of the thread resolves.
        const { document } = await savedInMain(
          params.scope,
          context,
          async () =>
            (
              await inProcess['core.annotation.thread.get'](
                { scope: params.scope, threadId: params.threadId },
                context,
              )
            ).file,
        );
        return { resolved: saved.resolved, document };
      },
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
