import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import {
  CanopyClientError,
  type CanopyClientQueryOptions,
} from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import {
  createFilesystemScopeResolver,
  filesystemDocumentBytesError,
  filesystemScopeError,
  isSafeFilesystemRelativePath,
  readNativeRootIdentity,
  requireFilesystemCatalogRevision,
  withVerifiedFilesystemCatalog,
  type FilesystemRootCatalog,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type { WorkspaceType } from '@canopy/desktop-shared/types';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_CHUNK_BYTES,
  WORKER_FILESYSTEM_DOCUMENT_BYTES_READ_ERROR_CODES,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyWorkspaceScope,
  type WorkerFilesystemDocumentBytesReadParams,
  type WorkerFilesystemDocumentBytesReadResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import {
  remoteBridgeControllerKind,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import type { FileBrowserRootsResult } from '../lib/file-browser-roots';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { validateId } from '../lib/validation';
import { getWorkspaceType } from '../lib/workspace-registry';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { carryDaemonError, legacyOperationError } from './daemon-error-carrier';
import {
  DAEMON_FILES_EXCLUDED_WORKSPACE_IDS,
  type DaemonFilesHostContext,
  type DaemonFilesReachability,
  type DaemonFilesRouteRequest,
  type DaemonFilesRouteSender,
} from './daemon-files-route';
import {
  isLocalWindowCaller,
  resolveLocalRouteScope,
  resolveReadRoutePlatform,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import {
  getElectronDaemonCallerLifetime,
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isElectronW5HandoffPending,
  setElectronDaemonFilesConsumerEnabled,
} from './electron-daemon-access';
import type { ElectronDaemonCallerLifetime } from './electron-daemon-caller-lifetime';
import { daemonUnreachableReason } from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { translateFilesServiceError } from './worker-filesystem-adapter';

/**
 * Per-platform production selection for `worker.filesystem.documentBytes.read`
 * (CAN-9912 L6): enabled on macOS, Linux and Windows.
 */
export const DAEMON_DOCUMENT_BYTES_PLATFORMS: Readonly<
  Record<ReadRoutePlatform, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const ROUTED_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> =
  new Set<WorkspaceType>(['single-repo', 'multi-repo', 'cowork']);

const DEFAULT_QUERY_DEADLINE_MS = 30_000;
const DOCUMENT_BYTES_ERROR_CODES: ReadonlySet<string> = new Set(
  WORKER_FILESYSTEM_DOCUMENT_BYTES_READ_ERROR_CODES,
);
const MAX_CONFLICT_RETRIES = 1;

export interface DaemonDocumentBytesQueryClient {
  readonly signal: AbortSignal;
  query(
    name: 'worker.filesystem.documentBytes.read',
    params: WorkerFilesystemDocumentBytesReadParams,
    options?: CanopyClientQueryOptions,
  ): Promise<WorkerFilesystemDocumentBytesReadResult>;
}

export interface DaemonDocumentBytesSession {
  readonly signal?: AbortSignal;
  readonly client: DaemonDocumentBytesQueryClient;
}

export interface DaemonDocumentBytesConnections {
  get(
    caller: CanopyCallerDescriptor,
    owner: AbortSignal,
  ): Promise<DaemonDocumentBytesSession>;
}

export interface DaemonDocumentBytesRouteOptions {
  readonly lifetime: ElectronDaemonCallerLifetime;
  /** Live host attribution only. An absent or retired bridge grants nothing. */
  readonly rangeBridgeKind?: (
    sender: DaemonFilesRouteSender,
    controllerDeviceId: string,
  ) => DeviceKind | null;
  readonly connections: () => DaemonDocumentBytesConnections;
  readonly hostContext: () => Promise<DaemonFilesHostContext>;
  readonly coworkManagedDirName: string;
  readonly workspaceType: (workspaceId: string) => WorkspaceType | null;
  readonly resolveWorktreeTargetIds: (
    projectId: string,
    worktreeId: string,
  ) => { projectId: string; worktreeId: string } | null;
  readonly createScopeResolver?: (
    context: DaemonFilesHostContext,
  ) => Promise<FilesystemScopeResolver>;
  readonly reachability?: DaemonFilesReachability;
  readonly queryDeadlineMs?: number;
  readonly platform?: ReadRoutePlatform | null;
}

export type DocumentBytesReadOutcome =
  | {
      readonly status: 'ready';
      readonly bytes: Uint8Array;
      readonly filename: string;
      readonly sizeBytes: number;
      readonly modifiedAtMs: number;
      readonly canonicalPath?: string;
    }
  | {
      readonly status: 'too-large';
      readonly maxBytes: number;
      readonly sizeBytes: number;
    }
  | {
      readonly status: 'missing';
    };

export interface DaemonDocumentBytesRoute {
  readDocumentBytes(
    params: {
      readonly operation?: 'worker.filesystem.documentBytes.read';
      readonly scope: {
        readonly workspaceId: string;
        readonly worktreeId: string;
      };
      readonly fileRootId: string;
      readonly relativePath: string;
      readonly maxFileBytes: number;
      readonly canonicalPath?: string;
    },
    context: {
      readonly caller: CanopyCallerDescriptor;
      readonly signal: AbortSignal;
    },
    request: DaemonFilesRouteRequest,
    direct: () => Promise<DocumentBytesReadOutcome>,
  ): Promise<DocumentBytesReadOutcome>;
  /**
   * One bounded chunk, as `worker.filesystem.documentBytes.read` answers it,
   * for a caller that pages the file itself (a paired phone's download).
   */
  readDocumentBytesChunk(
    params: Omit<WorkerFilesystemDocumentBytesReadParams, 'scope'> & {
      readonly scope: {
        readonly workspaceId: string;
        readonly worktreeId: string;
      };
    },
    context: {
      readonly caller: CanopyCallerDescriptor;
      readonly signal: AbortSignal;
    },
    request: DaemonFilesRouteRequest,
    /**
     * The in-process chunk reader, used only for an admitted caller whose
     * scope is a Bot project or an excluded workspace, which core-daemon
     * cannot resolve yet (compatibility debt, CAN-9912).
     */
    unservedScopeReader: () => Promise<WorkerFilesystemDocumentBytesReadResult>,
  ): Promise<WorkerFilesystemDocumentBytesReadResult>;
  dispose(): void;
}

class DocumentBytesReadUnavailable extends CanopyOperationError {
  constructor(error?: unknown) {
    super({
      kind: 'unavailable',
      message:
        "Couldn't read files because the background service is unavailable. Try again in a moment.",
      retry: { kind: 'same_request' },
    });
    carryDaemonError(this, error);
  }
}

export function legacyDocumentBytesReadUnavailable(
  error: unknown,
): Error | undefined {
  return error instanceof DocumentBytesReadUnavailable
    ? markIpcOperationPayload(legacyOperationError(error), {
        ...error.payload,
        code: 'worker.filesystem.daemonUnavailable',
        details: { effects: 'none' },
      })
    : undefined;
}

function isWindowsNetworkOrDevicePath(pathValue: string): boolean {
  const windowsPath = pathValue.replace(/\//g, '\\');
  return (
    windowsPath.startsWith('\\\\') ||
    windowsPath.startsWith('\\??\\') ||
    windowsPath.toUpperCase().startsWith('\\GLOBALROOT\\')
  );
}

function isInsideRoot(target: string, rootPath: string): boolean {
  return (
    target === rootPath ||
    target.startsWith(rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`)
  );
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (Reflect.get(error, 'code') === 'ENOENT' ||
      Reflect.get(error, 'code') === 'ENOTDIR')
  );
}

export type DocumentBytesIdentity =
  | {
      readonly kind: 'found';
      readonly fileRootId: string;
      readonly relativePath: string;
      readonly canonicalPath: string;
    }
  | {
      readonly kind: 'lexical-missing';
      readonly fileRootId: string;
      readonly relativePath: string;
    }
  | {
      readonly kind: 'outside-missing';
    };

/**
 * Resolves a caller-supplied absolute path to a portable `(fileRootId, relativePath)`
 * identity under the scope's roots. If the target does not exist yet (`ENOENT`),
 * a lexically contained path still produces a portable identity so a selected
 * daemon route fails closed on outage and lets core-daemon answer `notFound`.
 */
export async function resolveDocumentBytesIdentity(
  roots: FileBrowserRootsResult,
  absolutePath: string,
): Promise<DocumentBytesIdentity> {
  if (isWindowsNetworkOrDevicePath(absolutePath)) {
    throw new Error(
      'Invalid absolutePath: network and device paths are not allowed',
    );
  }
  const resolvedRoots: Array<{ readonly id: string; readonly path: string }> =
    [];
  for (const root of roots.roots) {
    try {
      resolvedRoots.push({
        id: root.repoId,
        path: await realpath(root.absolutePath),
      });
    } catch {
      // Missing optional root grants nothing.
    }
  }
  let target: string | null = null;
  try {
    target = await realpath(absolutePath);
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  if (target !== null) {
    let owner:
      | { readonly fileRootId: string; readonly relativePath: string }
      | undefined;
    let ownerDepth = -1;
    let isRoot = false;
    for (const root of resolvedRoots) {
      if (!isInsideRoot(target, root.path)) continue;
      if (target === root.path) {
        isRoot = true;
        continue;
      }
      if (root.path.length > ownerDepth) {
        ownerDepth = root.path.length;
        owner = {
          fileRootId: root.id,
          relativePath: relative(root.path, target).split(sep).join('/'),
        };
      }
    }
    if (owner) {
      return {
        kind: 'found',
        fileRootId: owner.fileRootId,
        relativePath: owner.relativePath,
        canonicalPath: target,
      };
    }
    throw filesystemDocumentBytesError(
      isRoot ? 'notRegularFile' : 'outsideRoots',
    );
  }
  // Target is missing: check lexical containment against resolved roots so
  // missing paths inside a root still traverse the daemon route.
  const lexicalTarget = resolve(absolutePath);
  let lexicalOwner:
    | { readonly fileRootId: string; readonly relativePath: string }
    | undefined;
  let lexicalDepth = -1;
  for (const root of resolvedRoots) {
    if (!isInsideRoot(lexicalTarget, root.path) || lexicalTarget === root.path)
      continue;
    const rel = relative(root.path, lexicalTarget).split(sep).join('/');
    if (!isSafeFilesystemRelativePath(rel)) continue;
    if (root.path.length > lexicalDepth) {
      lexicalDepth = root.path.length;
      lexicalOwner = { fileRootId: root.id, relativePath: rel };
    }
  }
  if (lexicalOwner) {
    return {
      kind: 'lexical-missing',
      fileRootId: lexicalOwner.fileRootId,
      relativePath: lexicalOwner.relativePath,
    };
  }
  return { kind: 'outside-missing' };
}

function readTooLargeSize(
  error: CanopyOperationError,
  maxBytes: number,
): number {
  const details = error.payload.details;
  if (
    details &&
    typeof details === 'object' &&
    'sizeBytes' in details &&
    typeof details.sizeBytes === 'number' &&
    Number.isFinite(details.sizeBytes)
  ) {
    return details.sizeBytes;
  }
  return maxBytes + 1;
}

/**
 * Loops bounded `worker.filesystem.documentBytes.read` chunks until EOF and
 * assembles an exact-sized `Uint8Array`. Retries the whole file once from
 * offset 0 on a mid-read `versionConflict` or `revisionConflict`.
 */
export async function readDocumentBytesWithChunks(
  params: {
    readonly scope: CanopyWorkspaceScope;
    readonly fileRootId: string;
    readonly relativePath: string;
    readonly maxFileBytes: number;
    readonly canonicalPath?: string;
    readonly maxChunkBytes?: number;
  },
  readChunk: (chunkParams: WorkerFilesystemDocumentBytesReadParams) => Promise<{
    readonly result: WorkerFilesystemDocumentBytesReadResult;
    readonly modifiedAtMs: number;
    readonly canonicalPath?: string;
  }>,
): Promise<DocumentBytesReadOutcome> {
  const maxChunkBytes = Math.min(
    params.maxChunkBytes ?? WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_CHUNK_BYTES,
    WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_CHUNK_BYTES,
  );
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let expectedVersion: string | undefined;
    let catalogRevision: string | undefined;
    let filename = '';
    let modifiedAtMs = 0;
    let canonicalPath = params.canonicalPath;
    let conflict = false;
    try {
      for (;;) {
        const chunk = await readChunk({
          scope: params.scope,
          fileRootId: params.fileRootId,
          relativePath: params.relativePath,
          offset,
          maxChunkBytes,
          maxFileBytes: params.maxFileBytes,
          ...(expectedVersion !== undefined && { expectedVersion }),
          ...(catalogRevision !== undefined && { catalogRevision }),
        });
        const { result } = chunk;
        if (result.offset !== offset) {
          throw filesystemDocumentBytesError('invalidState');
        }
        if (result.sizeBytes > params.maxFileBytes) {
          return {
            status: 'too-large',
            maxBytes: params.maxFileBytes,
            sizeBytes: result.sizeBytes,
          };
        }
        const decoded = Buffer.from(result.data, 'base64');
        if (decoded.byteLength !== result.bytesRead) {
          throw filesystemDocumentBytesError('invalidState');
        }
        if (!result.eof && result.bytesRead === 0) {
          throw filesystemDocumentBytesError('invalidState');
        }
        offset += decoded.byteLength;
        if (offset > params.maxFileBytes) {
          return {
            status: 'too-large',
            maxBytes: params.maxFileBytes,
            sizeBytes: offset,
          };
        }
        if (decoded.byteLength > 0) {
          chunks.push(decoded);
        }
        expectedVersion ??= result.version;
        catalogRevision ??= result.catalogRevision;
        filename = result.name;
        modifiedAtMs = chunk.modifiedAtMs;
        canonicalPath ??= chunk.canonicalPath;
        if (result.eof) {
          const bytes = new Uint8Array(offset);
          let cursor = 0;
          for (const part of chunks) {
            bytes.set(part, cursor);
            cursor += part.byteLength;
          }
          return {
            status: 'ready',
            bytes,
            filename,
            sizeBytes: offset,
            modifiedAtMs,
            ...(canonicalPath !== undefined && { canonicalPath }),
          };
        }
      }
    } catch (error) {
      if (error instanceof CanopyOperationError) {
        const code = error.payload.code;
        if (code === 'worker.filesystem.documentBytes.notFound') {
          return { status: 'missing' };
        }
        if (code === 'worker.filesystem.documentBytes.tooLarge') {
          return {
            status: 'too-large',
            maxBytes: params.maxFileBytes,
            sizeBytes: readTooLargeSize(error, params.maxFileBytes),
          };
        }
        if (
          attempt < MAX_CONFLICT_RETRIES &&
          (code === 'worker.filesystem.documentBytes.versionConflict' ||
            code === 'worker.filesystem.documentBytes.revisionConflict')
        ) {
          conflict = true;
        }
      }
      if (!conflict) throw error;
    }
  }
  throw filesystemDocumentBytesError('versionConflict');
}

/** One chunk of a scoped file named by this computer's path. */
export interface DocumentBytesChunkRequest {
  readonly scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  };
  readonly absolutePath: string;
  readonly offset: number;
  readonly maxChunkBytes: number;
  readonly maxFileBytes: number;
  readonly expectedVersion?: string;
}

export type DocumentBytesChunkOutcome =
  | {
      readonly status: 'ready';
      readonly result: WorkerFilesystemDocumentBytesReadResult;
      readonly canonicalPath?: string;
    }
  | { readonly status: 'missing' }
  | { readonly status: 'changed' }
  | { readonly status: 'too-large'; readonly maxBytes: number };

/**
 * One chunk read as an outcome: a missing file, a file over `maxFileBytes`
 * and a version conflict (an `expectedVersion` that no longer matches, or a
 * file that changed during the read) are answers, not errors.
 */
export async function readDocumentBytesChunkOutcome(
  read: () => Promise<WorkerFilesystemDocumentBytesReadResult>,
  maxFileBytes: number,
  canonicalPath?: string,
): Promise<DocumentBytesChunkOutcome> {
  try {
    const result = await read();
    if (result.sizeBytes > maxFileBytes)
      return { status: 'too-large', maxBytes: maxFileBytes };
    return {
      status: 'ready',
      result,
      ...(canonicalPath !== undefined && { canonicalPath }),
    };
  } catch (error) {
    if (error instanceof CanopyOperationError) {
      switch (error.payload.code) {
        case 'worker.filesystem.documentBytes.notFound':
          return { status: 'missing' };
        case 'worker.filesystem.documentBytes.tooLarge':
          return { status: 'too-large', maxBytes: maxFileBytes };
        case 'worker.filesystem.documentBytes.versionConflict':
          return { status: 'changed' };
      }
    }
    throw error;
  }
}

function routeError(
  kind: CanopyErrorPayload['kind'],
  message: string,
  retry: CanopyErrorPayload['retry'] = { kind: 'never' },
): CanopyOperationError {
  return new CanopyOperationError({ kind, message, retry });
}

function documentClosedError(): CanopyOperationError {
  return routeError('cancelled', 'The requesting window closed or reloaded.');
}

function routeChangedError(): CanopyOperationError {
  return routeError(
    'cancelled',
    'The Files read route changed while this read ran. Refresh and retry.',
    { kind: 'after_refresh', resource: 'filesystem-roots' },
  );
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(documentClosedError());
  return new Promise<T>((settle, reject) => {
    const onAbort = (): void => reject(documentClosedError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        settle(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function normalizeDaemonDocumentBytesError(
  error: unknown,
): CanopyOperationError {
  if (error instanceof DocumentBytesReadUnavailable) return error;
  const payload =
    error instanceof CanopyOperationError || error instanceof CanopyClientError
      ? error.payload
      : null;
  if (!payload)
    return routeError('internal', 'The daemon document bytes read failed.');
  const code =
    payload.code !== undefined && DOCUMENT_BYTES_ERROR_CODES.has(payload.code)
      ? payload.code
      : undefined;
  const normalized = new CanopyOperationError({
    kind: payload.kind,
    message: payload.message,
    ...(code !== undefined && { code }),
    ...(payload.details !== undefined && { details: payload.details }),
    retry:
      payload.retry.kind === 'after_refresh'
        ? payload.retry
        : { kind: 'never' },
  });
  return carryDaemonError(normalized, error);
}

function verifyChunkAgainstCatalog(
  params: WorkerFilesystemDocumentBytesReadParams,
  result: WorkerFilesystemDocumentBytesReadResult,
  catalog: FilesystemRootCatalog,
): {
  readonly result: WorkerFilesystemDocumentBytesReadResult;
  readonly modifiedAtMs: number;
} {
  const modifiedAtMs = Date.parse(result.modifiedAt);
  if (
    result.fileRootId !== params.fileRootId ||
    result.relativePath !== params.relativePath ||
    result.offset !== params.offset ||
    !catalog.byId.has(result.fileRootId) ||
    !Number.isFinite(modifiedAtMs)
  ) {
    throw filesystemScopeError('documentBytes', 'invalidState');
  }
  return { result, modifiedAtMs };
}

const UNOBSERVED_REACHABILITY: DaemonFilesReachability = {
  isLatched: () => false,
  noteFallback: () => undefined,
};

/** The exact window asked for, at the pinned version, from either reader. */
function checkRangeWindow(
  params: Pick<
    WorkerFilesystemDocumentBytesReadParams,
    'offset' | 'maxChunkBytes' | 'expectedVersion'
  >,
  result: WorkerFilesystemDocumentBytesReadResult,
): WorkerFilesystemDocumentBytesReadResult {
  // A short window could omit part of a secret crossing the range edge.
  if (
    result.bytesRead !==
    Math.min(params.maxChunkBytes, result.sizeBytes - params.offset)
  )
    throw filesystemDocumentBytesError('invalidState');
  if (
    params.expectedVersion !== undefined &&
    result.version !== params.expectedVersion
  )
    throw filesystemDocumentBytesError('versionConflict');
  return result;
}

export function createDaemonDocumentBytesRoute(
  options: DaemonDocumentBytesRouteOptions,
): DaemonDocumentBytesRoute {
  const queryDeadlineMs = options.queryDeadlineMs ?? DEFAULT_QUERY_DEADLINE_MS;
  const platform =
    options.platform !== undefined
      ? options.platform
      : resolveReadRoutePlatform();
  const reachability = options.reachability ?? UNOBSERVED_REACHABILITY;
  const routeLifetime = new AbortController();
  let disposed = false;
  let resolver:
    | { key: string; resolve: Promise<FilesystemScopeResolver> }
    | undefined;

  const scopeResolverFor = (
    context: DaemonFilesHostContext,
  ): Promise<FilesystemScopeResolver> => {
    const key = JSON.stringify([
      context.authorityId,
      context.canonicalDataRoot,
    ]);
    if (resolver?.key === key) return resolver.resolve;
    const pending = (
      options.createScopeResolver ??
      ((host: DaemonFilesHostContext): Promise<FilesystemScopeResolver> =>
        createFilesystemScopeResolver({
          canonicalDataRoot: host.canonicalDataRoot,
          authorityId: host.authorityId,
          targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
          coworkManagedDirName: options.coworkManagedDirName,
          paths: { join, resolve, isAbsolute, sep, basename },
          rootIdentity: readNativeRootIdentity,
        }))
    )(context);
    const entry = { key, resolve: pending };
    resolver = entry;
    void pending.catch(() => {
      if (resolver === entry) resolver = undefined;
    });
    return pending;
  };

  // Only the range channel admits a bridge. The host already checked the
  // controller profile and arguments before replaying IPC on this sender.
  const admitsRangeBridge = (
    caller: CanopyCallerDescriptor,
    sender: DaemonFilesRouteSender,
  ): boolean => {
    const bridge = remoteBridgeOfCaller(caller);
    if (
      !bridge?.controllerDeviceId ||
      bridge.bridgeId !== sender.id ||
      caller.interfaceKind !== 'desktop' ||
      caller.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID ||
      !caller.grants.includes('worker.filesystem.read')
    )
      return false;
    const kind = options.rangeBridgeKind?.(sender, bridge.controllerDeviceId);
    return kind === 'mobile' || kind === 'desktop';
  };

  const admitsCaller = (
    purpose: 'preview' | 'range',
    caller: CanopyCallerDescriptor,
    sender: DaemonFilesRouteSender,
  ): boolean =>
    isLocalWindowCaller(caller, sender.id) ||
    (purpose === 'range' && admitsRangeBridge(caller, sender));

  // Scopes core-daemon refuses to resolve (daemon-read-route-guard.ts
  // resolveLocalRouteScope). An admitted range read of one stays in process,
  // as previews of the same files do, until the daemon can serve them.
  const isUnservedRangeScope = (
    scope: { readonly workspaceId: string; readonly worktreeId: string },
    caller: CanopyCallerDescriptor,
    sender: DaemonFilesRouteSender,
  ): boolean =>
    !disposed &&
    platform !== null &&
    DAEMON_DOCUMENT_BYTES_PLATFORMS[platform] &&
    admitsCaller('range', caller, sender) &&
    (isBotProjectId(scope.workspaceId) ||
      DAEMON_FILES_EXCLUDED_WORKSPACE_IDS.has(scope.workspaceId));

  const select = (
    purpose: 'preview' | 'range',
    scope: CanopyWorkspaceScope,
    caller: CanopyCallerDescriptor,
    sender: DaemonFilesRouteSender,
  ): {
    readonly scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    };
    readonly caller: CanopyCallerDescriptor;
    readonly sender: DaemonFilesRouteSender;
  } | null => {
    if (disposed || platform === null) return null;
    if (!DAEMON_DOCUMENT_BYTES_PLATFORMS[platform]) return null;
    if (!admitsCaller(purpose, caller, sender)) return null;
    const target = resolveLocalRouteScope({
      scope,
      shape: 'worktree',
      lookups: {
        resolveWorktreeTargetIds: options.resolveWorktreeTargetIds,
        workspaceType: options.workspaceType,
        excludedWorkspaceIds: DAEMON_FILES_EXCLUDED_WORKSPACE_IDS,
        routedWorkspaceTypes: ROUTED_WORKSPACE_TYPES,
      },
    });
    if (target?.shape !== 'worktree') return null;
    return {
      scope: { workspaceId: target.workspaceId, worktreeId: target.worktreeId },
      caller,
      sender,
    };
  };

  type ChunkFetcher = (
    chunkParams: WorkerFilesystemDocumentBytesReadParams,
  ) => Promise<{
    readonly result: WorkerFilesystemDocumentBytesReadResult;
    readonly modifiedAtMs: number;
  }>;

  /** Only a whole-document preview may use a direct reader on non-selection. */
  const daemonChunkFetcher = (
    purpose: 'preview' | 'range',
    requestScope: { readonly workspaceId: string; readonly worktreeId: string },
    context: {
      readonly caller: CanopyCallerDescriptor;
      readonly signal: AbortSignal;
    },
    request: DaemonFilesRouteRequest,
  ): {
    readonly scope: CanopyWorkspaceScope;
    readonly fetch: ChunkFetcher;
  } | null => {
    const plan = select(purpose, requestScope, context.caller, request.sender);
    if (!plan) return null;
    try {
      validateId(requestScope.workspaceId, 'projectId');
      validateId(requestScope.worktreeId, 'worktreeId');
    } catch (error) {
      const failure = translateFilesServiceError(error);
      throw new CanopyOperationError(failure.payload, failure.runtimeCause);
    }

    const owner = options.lifetime.ownerFor(plan.sender);
    const signal = AbortSignal.any([
      context.signal,
      owner,
      routeLifetime.signal,
    ]);
    const throwIfInvalidated = (): void => {
      if (disposed) throw routeChangedError();
      if (owner.aborted) throw documentClosedError();
    };

    const fetchChunk = async (
      chunkParams: WorkerFilesystemDocumentBytesReadParams,
    ): Promise<{
      readonly result: WorkerFilesystemDocumentBytesReadResult;
      readonly modifiedAtMs: number;
    }> => {
      throwIfInvalidated();
      let host: DaemonFilesHostContext;
      let resolveScope: FilesystemScopeResolver;
      try {
        host = await options.hostContext();
        resolveScope = await scopeResolverFor(host);
      } catch (error) {
        throwIfInvalidated();
        reachability.noteFallback('host_unavailable');
        throw new DocumentBytesReadUnavailable(error);
      }
      const scope: CanopyWorkspaceScope = {
        ...plan.scope,
        authorityId: host.authorityId,
      };
      const dependencies = await resolveScope(scope, 'documentBytes');
      throwIfInvalidated();
      if (reachability.isLatched()) throw new DocumentBytesReadUnavailable();
      let session: DaemonDocumentBytesSession;
      try {
        session = await raceAbort(
          options
            .connections()
            .get({ ...plan.caller, authorityId: host.authorityId }, owner),
          signal,
        );
      } catch (error) {
        throwIfInvalidated();
        const reason: BackgroundServiceUnreachableReason | null =
          daemonUnreachableReason(error);
        if (!reason) throw error;
        reachability.noteFallback(reason);
        throw new DocumentBytesReadUnavailable(error);
      }
      const currentClient = (): DaemonDocumentBytesQueryClient => {
        throwIfInvalidated();
        try {
          const client = session.client;
          if (!session.signal?.aborted && !client.signal.aborted) return client;
        } catch (error) {
          reachability.noteFallback(
            daemonUnreachableReason(error) ?? 'connection_lost',
          );
          throw new DocumentBytesReadUnavailable(error);
        }
        throw new DocumentBytesReadUnavailable();
      };
      const client = currentClient();
      const requireSameBackend = (): void => {
        if (currentClient() !== client)
          throw new DocumentBytesReadUnavailable();
      };
      let result: WorkerFilesystemDocumentBytesReadResult;
      try {
        result = await client.query(
          'worker.filesystem.documentBytes.read',
          { ...chunkParams, scope },
          {
            signal,
            metadata: {
              deadlineAt: new Date(Date.now() + queryDeadlineMs).toISOString(),
            },
          },
        );
      } catch (error) {
        if (!signal.aborted) requireSameBackend();
        const payload =
          error instanceof CanopyClientError ||
          error instanceof CanopyOperationError
            ? error.payload
            : undefined;
        if (
          payload?.kind === 'not_found' &&
          payload.code === undefined &&
          payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
        ) {
          throw new DocumentBytesReadUnavailable(error);
        }
        throw normalizeDaemonDocumentBytesError(error);
      }
      requireSameBackend();
      const revision = requireFilesystemCatalogRevision(
        result,
        'documentBytes',
      );
      return withVerifiedFilesystemCatalog(
        scope,
        revision,
        dependencies,
        'documentBytes',
        (catalog) =>
          Promise.resolve(
            verifyChunkAgainstCatalog(chunkParams, result, catalog),
          ),
      ).finally(requireSameBackend);
    };
    return { scope: plan.scope, fetch: fetchChunk };
  };

  return {
    async readDocumentBytes(params, context, request, direct) {
      const daemon = daemonChunkFetcher(
        'preview',
        params.scope,
        context,
        request,
      );
      if (!daemon) return direct();
      try {
        return await readDocumentBytesWithChunks(
          {
            scope: daemon.scope,
            fileRootId: params.fileRootId,
            relativePath: params.relativePath,
            maxFileBytes: params.maxFileBytes,
            ...(params.canonicalPath !== undefined && {
              canonicalPath: params.canonicalPath,
            }),
          },
          daemon.fetch,
        );
      } catch (error) {
        if (error instanceof DocumentBytesReadUnavailable) throw error;
        throw normalizeDaemonDocumentBytesError(error);
      }
    },
    // file:read-range goes to core-daemon, including paired downloads. A
    // caller that fails admission is refused. Only an admitted caller whose
    // scope is a Bot project or an excluded workspace, which the daemon
    // cannot resolve yet, reads in process. An outage or a lost lease never
    // retries against the host filesystem.
    async readDocumentBytesChunk(
      params,
      context,
      request,
      unservedScopeReader,
    ) {
      const daemon = daemonChunkFetcher(
        'range',
        params.scope,
        context,
        request,
      );
      if (!daemon) {
        if (!isUnservedRangeScope(params.scope, context.caller, request.sender))
          throw routeError('permission_denied', 'File range read refused.');
        return checkRangeWindow(params, await unservedScopeReader());
      }
      try {
        const { result } = await daemon.fetch({
          ...params,
          scope: daemon.scope,
        });
        return checkRangeWindow(params, result);
      } catch (error) {
        if (error instanceof DocumentBytesReadUnavailable) throw error;
        throw normalizeDaemonDocumentBytesError(error);
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      routeLifetime.abort();
    },
  };
}

let singleton: DaemonDocumentBytesRoute | undefined;

export function getDesktopDaemonDocumentBytesRoute(): DaemonDocumentBytesRoute {
  if (singleton) return singleton;
  const health = getElectronDaemonHealth();
  setElectronDaemonFilesConsumerEnabled(true);
  singleton = createDaemonDocumentBytesRoute({
    lifetime: getElectronDaemonCallerLifetime(),
    rangeBridgeKind: (sender, deviceId) =>
      resolveRemoteBridgeSender(sender) === deviceId
        ? remoteBridgeControllerKind(sender)
        : null,
    connections: getElectronDaemonConnections,
    hostContext: getElectronDaemonFilesContext,
    coworkManagedDirName: BRAND.storage.projectConfigDirNames[0],
    workspaceType: getWorkspaceType,
    resolveWorktreeTargetIds,
    reachability: {
      isLatched: () => health.isLatched() || isElectronW5HandoffPending(),
      noteFallback: (reason) => health.noteFallback('files_reads', reason),
    },
  });
  return singleton;
}

export function disposeDesktopDaemonDocumentBytesRoute(): void {
  singleton?.dispose();
  singleton = undefined;
}
