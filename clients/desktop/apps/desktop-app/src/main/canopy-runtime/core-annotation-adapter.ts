import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import { isAbsolute, relative, sep } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { confinedBelow } from '@canopy/core-runtime/node/annotations/daemon-annotation-reads';
import { DAEMON_ANNOTATION_WRITE_PLATFORMS } from '@canopy/core-runtime/node/annotations/daemon-writer-row';
import {
  createAnnotationOperations,
  createFileAnnotationEngine,
  projectAnnotationRoots,
  type AnnotationFileRoot,
  type AnnotationOperations,
} from '@canopy/core-runtime/node/annotations';
import {
  assertStorageWriteAllowed,
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import type {
  AnnotationScope,
  CanonicalFileAnnotationDocument,
  CanopyInstructionHandler,
  CanopyQueryHandler,
} from '@canopy/protocol/canopy-core';
import {
  isDaemonScope,
  withDaemonAnnotationReads,
} from '../lib/daemon-annotation-reads-route';
import { getFileBrowserRoots } from '../lib/file-browser-roots';
import { getDataDir, getFileAnnotationsStateFilePath } from '../lib/paths';
import { isWritableScope } from '../lib/read-only-scope';
import { validateId } from '../lib/validation';

/*
 * Registers `core.annotation.*` on the desktop dispatcher (CAN-4104). The
 * portable engine in `@canopy/core-runtime/node/annotations` reads and writes each
 * worktree's file-annotations state file; this adapter is its only owner in
 * Electron main and resolves the state file with main's canonical path helper.
 * IPC handlers, agent tools and the renderer relay reach it only through the
 * dispatcher, and its instruction handlers publish `file-annotations:updated`
 * for each committed write.
 */

type AnnotationQueryName =
  | 'core.annotation.document.get'
  | 'core.annotation.thread.get'
  | 'core.annotation.thread.list';

type AnnotationInstructionName =
  | 'core.annotation.document.save'
  | 'core.annotation.document.append'
  | 'core.annotation.document.dismiss'
  | 'core.annotation.thread.reply';

export interface CoreAnnotationAdapter {
  queries: {
    [Name in AnnotationQueryName]: CanopyQueryHandler<
      Name,
      CanopyHandlerContext
    >;
  };
  instructions: {
    [Name in AnnotationInstructionName]: CanopyInstructionHandler<
      Name,
      CanopyHandlerContext
    >;
  };
}

/**
 * The scope as host storage sees it. The contract already refuses unsafe IDs;
 * this repeats the check so the state path, file roots and read-only check
 * never derive from an unvalidated ID, whichever binding dispatched the call.
 */
function hostScope(scope: AnnotationScope): AnnotationScope {
  try {
    validateId(scope.projectId, 'projectId');
    validateId(scope.worktreeId, 'worktreeId');
  } catch (error) {
    throw new CanopyOperationError(
      {
        kind: 'invalid_argument',
        message: 'Invalid annotation scope.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
  return scope;
}

/** The state file's path below the data root, part by part; none when it isn't below it. */
function stateParts(requested: AnnotationScope): string[] | undefined {
  const scope = hostScope(requested);
  const below = relative(
    getDataDir(),
    getFileAnnotationsStateFilePath(scope.projectId, scope.worktreeId),
  );
  return below === '' ||
    below === '..' ||
    below.startsWith(`..${sep}`) ||
    isAbsolute(below)
    ? undefined
    : below.split(sep);
}

/** Whether the daemon owns the store on this host. */
function daemonOwnsHere(): boolean {
  return (
    evaluateStorageWrite('file_annotations', 'daemon', STORAGE_OWNERSHIP)
      .allowed &&
    DAEMON_ANNOTATION_WRITE_PLATFORMS[hostPlatformOperatingSystem()]
  );
}

/**
 * As the daemon's host: no folder on the state file's path, and not the file,
 * is a link. Refused naming no path.
 */
async function assertConfined(scope: AnnotationScope): Promise<void> {
  const parts = stateParts(scope);
  if (parts === undefined || !(await confinedBelow(getDataDir(), parts)))
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: "These file comments can't be used through a linked folder.",
      retry: { kind: 'never' },
    });
}

// One catalog read serves a call's projection in and out of the dispatcher.
const ROOTS_TTL_MS = 2_000;
const rootsCache = new Map<
  string,
  { expiresAt: number; roots: Promise<readonly AnnotationFileRoot[]> }
>();

async function readRoots(
  scope: AnnotationScope,
): Promise<readonly AnnotationFileRoot[]> {
  try {
    const { roots } = await getFileBrowserRoots(
      scope.projectId,
      scope.worktreeId,
    );
    return await projectAnnotationRoots(
      roots.map((root) => ({
        id: root.repoId,
        absolutePath: root.absolutePath,
      })),
      getDataDir(),
      hostPlatformOperatingSystem(),
    );
  } catch {
    // A scope without file roots keeps its documents through host handles.
    return [];
  }
}

/** The scope's file roots with their host paths, briefly cached. */
export async function readAnnotationFileRoots(
  requested: AnnotationScope,
): Promise<readonly AnnotationFileRoot[]> {
  const scope = hostScope(requested);
  const key = JSON.stringify([getDataDir(), scope.projectId, scope.worktreeId]);
  const now = Date.now();
  const cached = rootsCache.get(key);
  if (cached && cached.expiresAt > now) return cached.roots;
  const roots = readRoots(scope);
  rootsCache.set(key, { expiresAt: now + ROOTS_TTL_MS, roots });
  rootsCache.forEach((entry, entryKey) => {
    if (entry.expiresAt <= now) rootsCache.delete(entryKey);
  });
  return roots;
}

let desktopAnnotationOperations: AnnotationOperations | undefined;

/** The app's annotation operations; the engine touches storage per call. */
export function getDesktopAnnotationOperations(): AnnotationOperations {
  if (desktopAnnotationOperations) return desktopAnnotationOperations;
  const operations = createAnnotationOperations({
    engine: createFileAnnotationEngine({
      statePath: (requested) => {
        const scope = hostScope(requested);
        return getFileAnnotationsStateFilePath(
          scope.projectId,
          scope.worktreeId,
        );
      },
      dataRoot: getDataDir,
      platform: hostPlatformOperatingSystem(),
      flushDirectory,
      // Refused once the daemon owns the store; reads stay open (CAN-4735).
      // A host excluded by DAEMON_ANNOTATION_WRITE_PLATFORMS keeps it with
      // main even where the rows name the daemon, and skips the check for
      // that refusal only. So does a scope the daemon never serves (a Bot's
      // or the app's own), whose file the flip leaves.
      admitWrite: async (scope) => {
        if (
          evaluateStorageWrite('file_annotations', 'daemon', STORAGE_OWNERSHIP)
            .allowed
        ) {
          if (!DAEMON_ANNOTATION_WRITE_PLATFORMS[hostPlatformOperatingSystem()])
            return;
          if (!(await isDaemonScope(scope))) return assertConfined(scope);
        }
        assertStorageWriteAllowed(
          'file_annotations',
          'electron_main',
          STORAGE_OWNERSHIP,
        );
      },
    }),
    roots: readAnnotationFileRoots,
    // Shared-container recipient scopes stay read-only for every binding,
    // including the renderer relay, which bypasses the IPC projection.
    isWritable: (scope) => isWritableScope(hostScope(scope).projectId),
  });
  // Main's own reads refuse a linked state file too, as the daemon's do.
  const confined = async (scope: AnnotationScope): Promise<void> => {
    if (daemonOwnsHere()) await assertConfined(scope);
  };
  desktopAnnotationOperations = {
    ...operations,
    getDocument: async (
      params,
    ): ReturnType<AnnotationOperations['getDocument']> => {
      await confined(params.scope);
      return operations.getDocument(params);
    },
    getThread: async (
      params,
    ): ReturnType<AnnotationOperations['getThread']> => {
      await confined(params.scope);
      return operations.getThread(params);
    },
    listThreads: async (
      params,
    ): ReturnType<AnnotationOperations['listThreads']> => {
      await confined(params.scope);
      return operations.listThreads(params);
    },
  };
  return desktopAnnotationOperations;
}

/** Announces a committed write; must not throw. */
export type AnnotationUpdatePublisher = (
  scope: AnnotationScope,
  document: CanonicalFileAnnotationDocument,
) => Promise<void>;

export interface CoreAnnotationAdapterOptions {
  operations?: AnnotationOperations | (() => AnnotationOperations);
  publish: AnnotationUpdatePublisher;
}

export function createCoreAnnotationAdapter({
  operations = getDesktopAnnotationOperations,
  publish,
}: CoreAnnotationAdapterOptions): CoreAnnotationAdapter {
  const resolve = (): AnnotationOperations =>
    typeof operations === 'function' ? operations() : operations;
  // The one publication point for every binding: a write is announced only
  // after its owner, this engine or the daemon, committed it, and a refused
  // or failed write never is.
  const committed = async <
    Result extends { document: CanonicalFileAnnotationDocument },
  >(
    scope: AnnotationScope,
    write: Result | Promise<Result>,
  ): Promise<Result> => {
    const result = await write;
    try {
      await publish(scope, result.document);
    } catch {
      // The write is durable; a failed announcement cannot undo it.
    }
    return result;
  };
  const store: CoreAnnotationAdapter = {
    queries: {
      'core.annotation.document.get': (params) => resolve().getDocument(params),
      'core.annotation.thread.get': (params) => resolve().getThread(params),
      'core.annotation.thread.list': (params) => resolve().listThreads(params),
    },
    instructions: {
      'core.annotation.document.save': (params) =>
        resolve().saveDocument(params),
      'core.annotation.document.append': (params) =>
        resolve().appendAnnotations(params),
      'core.annotation.document.dismiss': (params) =>
        resolve().dismissAnnotation(params),
      'core.annotation.thread.reply': (params) =>
        resolve().replyToThread(params),
    },
  };
  // CAN-4735: the desktop store's reads are routed to the daemon where
  // selected, and its writes where the daemon owns them.
  const routed =
    operations === getDesktopAnnotationOperations
      ? withDaemonAnnotationReads(store, readAnnotationFileRoots)
      : store;
  const writes = routed.instructions;
  return {
    queries: routed.queries,
    instructions: {
      'core.annotation.document.save': (params, context) =>
        committed(
          params.scope,
          writes['core.annotation.document.save'](params, context),
        ),
      'core.annotation.document.append': (params, context) =>
        committed(
          params.scope,
          writes['core.annotation.document.append'](params, context),
        ),
      'core.annotation.document.dismiss': (params, context) =>
        committed(
          params.scope,
          writes['core.annotation.document.dismiss'](params, context),
        ),
      'core.annotation.thread.reply': (params, context) =>
        committed(
          params.scope,
          writes['core.annotation.thread.reply'](params, context),
        ),
    },
  };
}
