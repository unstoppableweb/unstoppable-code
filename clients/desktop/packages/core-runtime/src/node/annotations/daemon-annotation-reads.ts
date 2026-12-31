import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ANNOTATION_GRANTS,
  ANNOTATION_INSTRUCTION_DEFINITIONS,
  ANNOTATION_QUERY_DEFINITIONS,
  type AnnotationScope,
} from '@canopy/protocol/canopy-core';
import { isReservedProjectId } from '@canopy/protocol/chat-targets';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { CanopyOperationError } from '../../runtime/errors';
import {
  assertStorageWriteAllowed,
  type StorageOwnershipRow,
} from '../../storage';
import { whenMissing } from '../file-set-backup';
import {
  readFilesystemScope,
  type FilesystemScopeCatalog,
} from '../filesystem/scope-reader';
import type { FilesystemScopeResolver } from '../filesystem/scope-resolver';
import { isValidId } from '../identifiers';
import {
  worktreeRowFor,
  worktreeStorageKeyOfRow,
} from '../w5/worktree-storage-keys';
import { projectAnnotationRoots } from './data-root-paths';
import { createFileAnnotationEngine } from './engine';
import {
  createAnnotationOperations,
  type AnnotationOperationsHost,
} from './operations';

/*
 * CAN-4735: the daemon's host for `core.annotation.document.get`,
 * `core.annotation.thread.get` and `core.annotation.thread.list`. It serves
 * only a scope it finds in this data root's tracking records: the workspace
 * in `workspaces/index.json`, the worktree in its catalog, with file roots.
 * Anything else is refused before the state file path is built, never read
 * from a guessed or broader directory. The same host writes only where
 * the platform and file_annotations ownership row admit the daemon.
 */

export {
  activateFileAnnotationsOwnerFlip,
  opensFileAnnotationWrites,
} from './owner-flip-activation';
export { isDaemonAnnotationsWriter } from './daemon-writer-row';

/** The grants a daemon client needs for the annotation reads. */
export const CORE_ANNOTATION_READ_CALLER_GRANTS = [
  ANNOTATION_GRANTS.read,
] as const;

/** The grant a daemon client needs for the annotation writes. */
export const CORE_ANNOTATION_WRITE_CALLER_GRANTS = [
  ANNOTATION_GRANTS.write,
] as const;

export interface DaemonAnnotationReadHostOptions {
  /** The canonical data root the daemon serves. */
  dataRoot: string;
  /** The host's operating system (`PlatformServices.os`). */
  platform: PlatformOperatingSystem;
  /** The daemon's filesystem scope resolver, as the Files reads use it. */
  resolveScope: FilesystemScopeResolver;
  /**
   * The rows each write is admitted against. Given only where they name the
   * daemon the writer and its owner flip opened writes; without them the
   * host is read-only.
   */
  writeOwnership?: readonly StorageOwnershipRow[];
  /**
   * Whether the owner flip has opened the writes yet; until then each write
   * is refused capability_unavailable before anything is read (7b-2).
   */
  writesOpen?: () => boolean;
}

/** A scope's read-only operations host, resolved from trusted records. */
export type DaemonAnnotationReadHost = (
  scope: AnnotationScope,
) => Promise<AnnotationOperationsHost>;

// Never not_found: Electron main reads a not_found answer as a lapsed lease
// and re-reads in process. The message names no path.
function unavailable(
  missing: 'scope' | 'worktree' | 'roots' | 'state path',
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message: `The daemon can't read annotations without a tracked ${missing}.`,
      retry: { kind: 'never' },
    },
    cause,
  );
}

/**
 * Whether each part of `parts` below `root` that exists is a real folder, and
 * the last a regular file: the flip's scan rule, so a link never leads out.
 */
export async function confinedBelow(
  root: string,
  parts: readonly string[],
): Promise<boolean> {
  let at = root;
  for (const [index, part] of parts.entries()) {
    at = join(at, part);
    const stats = await lstat(at).catch(whenMissing(undefined));
    if (stats === undefined) return true;
    if (index < parts.length - 1 ? !stats.isDirectory() : !stats.isFile())
      return false;
  }
  return true;
}

/** Builds each call's host only once its scope resolves. */
export function createDaemonAnnotationReadHost(
  options: DaemonAnnotationReadHostOptions,
): DaemonAnnotationReadHost {
  const { dataRoot, platform, resolveScope, writeOwnership, writesOpen } =
    options;
  return async (scope) => {
    // As Electron main's hostScope: no unvalidated ID reaches a path.
    if (!isValidId(scope.projectId) || !isValidId(scope.worktreeId))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid annotation scope.',
        retry: { kind: 'never' },
      });
    // Bots and the app's own scopes (the shared-container viewer among them)
    // keep Electron main's guards; the daemon never serves them.
    if (isReservedProjectId(scope.projectId)) throw unavailable('scope');
    const selector = {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    };
    let dependencies: Awaited<ReturnType<FilesystemScopeResolver>>;
    try {
      dependencies = await resolveScope(selector, 'roots');
    } catch (error) {
      throw unavailable('scope', error);
    }
    let catalog: FilesystemScopeCatalog;
    try {
      catalog = await readFilesystemScope(selector, dependencies, 'roots');
    } catch (error) {
      throw unavailable('worktree', error);
    }
    if (catalog.roots.length === 0) throw unavailable('roots');
    const row = worktreeRowFor(scope.projectId, scope.worktreeId);
    // A Cowork entry has no worktree row; the scope reader confirmed its ID.
    // Any other miss is refused, never read from the raw ID's folder.
    const cowork =
      catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID)?.kind === 'standalone';
    const storageKey = row
      ? worktreeStorageKeyOfRow(row)
      : cowork
        ? scope.worktreeId
        : undefined;
    if (!isValidId(storageKey)) throw unavailable('state path');
    const parts = [
      'workspaces',
      scope.projectId,
      'worktree-data',
      storageKey,
      'file-annotations.json',
    ];
    // A writer touches only what the owner flip's scan backs up (gate item 7).
    // A read-only host reads as Electron main's in-process read does.
    if (writeOwnership && !(await confinedBelow(dataRoot, parts)))
      throw unavailable('state path');
    const statePath = join(dataRoot, ...parts);
    const roots = await projectAnnotationRoots(
      catalog.roots.map((root) => ({
        id: root.id,
        absolutePath: root.absolutePath,
      })),
      dataRoot,
      platform,
    );
    return {
      engine: createFileAnnotationEngine({
        statePath: () => statePath,
        dataRoot: () => dataRoot,
        platform,
        // Admitted per write, before the state file is touched; written at
        // version 2, which builds that write only version 1 refuse (7b-2).
        ...(writeOwnership && {
          stateVersion: 2,
          admitWrite: () => {
            if (writesOpen?.() === false)
              throw new CanopyOperationError({
                kind: 'capability_unavailable',
                message: "This daemon isn't serving annotation changes yet.",
                retry: { kind: 'never' },
              });
            assertStorageWriteAllowed(
              'file_annotations',
              'daemon',
              writeOwnership,
            );
          },
        }),
      }),
      roots: () => Promise.resolve(roots),
      isWritable: () => writeOwnership !== undefined,
    };
  };
}

/** The three annotation reads over the daemon's read-only host. */
export function createCoreAnnotationReadModule(
  host: DaemonAnnotationReadHost,
): RuntimeModule {
  const operations = async (
    scope: AnnotationScope,
  ): Promise<ReturnType<typeof createAnnotationOperations>> =>
    createAnnotationOperations(await host(scope));
  return defineRuntimeModule({
    name: 'core.annotation.read',
    plane: 'core',
    definitions: {
      queries: ANNOTATION_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.annotation.document.get': async (params) =>
          (await operations(params.scope)).getDocument(params),
        'core.annotation.thread.get': async (params) =>
          (await operations(params.scope)).getThread(params),
        'core.annotation.thread.list': async (params) =>
          (await operations(params.scope)).listThreads(params),
      },
      instructions: {},
      streams: {},
    },
  });
}

/** The four annotation writes over a host built with `writeOwnership`. */
export function createCoreAnnotationWriteModule(
  host: DaemonAnnotationReadHost,
): RuntimeModule {
  const operations = async (
    scope: AnnotationScope,
  ): Promise<ReturnType<typeof createAnnotationOperations>> =>
    createAnnotationOperations(await host(scope));
  return defineRuntimeModule({
    name: 'core.annotation.write',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: ANNOTATION_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.annotation.document.save': async (params) =>
          (await operations(params.scope)).saveDocument(params),
        'core.annotation.document.append': async (params) =>
          (await operations(params.scope)).appendAnnotations(params),
        'core.annotation.document.dismiss': async (params) =>
          (await operations(params.scope)).dismissAnnotation(params),
        'core.annotation.thread.reply': async (params) =>
          (await operations(params.scope)).replyToThread(params),
      },
      streams: {},
    },
  });
}
