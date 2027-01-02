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

function daemonOwnsHere(): boolean {
  return (
    evaluateStorageWrite('file_annotations', 'daemon', STORAGE_OWNERSHIP)
      .allowed &&
    DAEMON_ANNOTATION_WRITE_PLATFORMS[hostPlatformOperatingSystem()]
  );
}

async function assertConfined(scope: AnnotationScope): Promise<void> {
  const parts = stateParts(scope);
  if (parts === undefined || !(await confinedBelow(getDataDir(), parts)))
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: "These file comments can't be used through a linked folder.",
      retry: { kind: 'never' },
    });
}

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
    return [];
  }
}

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
    isWritable: (scope) => isWritableScope(hostScope(scope).projectId),
  });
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

export type AnnotationUpdatePublisher = (
  scope: AnnotationScope,
  document: CanonicalFileAnnotationDocument,
) => Promise<void>;

export function createCoreAnnotationAdapter({
  publish,
}: {
  publish: AnnotationUpdatePublisher;
}): CoreAnnotationAdapter {
  const committed = async <
    Result extends { document: CanonicalFileAnnotationDocument },
  >(
    scope: AnnotationScope,
    write: Result | Promise<Result>,
  ): Promise<Result> => {
    const result = await write;
    try {
      await publish(scope, result.document);
    } catch {}
    return result;
  };
  const store: CoreAnnotationAdapter = {
    queries: {
      'core.annotation.document.get': (params) =>
        getDesktopAnnotationOperations().getDocument(params),
      'core.annotation.thread.get': (params) =>
        getDesktopAnnotationOperations().getThread(params),
      'core.annotation.thread.list': (params) =>
        getDesktopAnnotationOperations().listThreads(params),
    },
    instructions: {
      'core.annotation.document.save': (params) =>
        getDesktopAnnotationOperations().saveDocument(params),
      'core.annotation.document.append': (params) =>
        getDesktopAnnotationOperations().appendAnnotations(params),
      'core.annotation.document.dismiss': (params) =>
        getDesktopAnnotationOperations().dismissAnnotation(params),
      'core.annotation.thread.reply': (params) =>
        getDesktopAnnotationOperations().replyToThread(params),
    },
  };
  const routed = withDaemonAnnotationReads(store, readAnnotationFileRoots);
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
