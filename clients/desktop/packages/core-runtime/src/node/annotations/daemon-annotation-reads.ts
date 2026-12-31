import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ANNOTATION_GRANTS,
  ANNOTATION_INSTRUCTION_DEFINITIONS,
  ANNOTATION_QUERY_DEFINITIONS,
  type AnnotationHostFile,
  type AnnotationScope,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  isReservedProjectId,
} from '@canopy/protocol/chat-targets';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import {
  canopyPermissionDeniedError,
  CanopyOperationError,
} from '../../runtime/errors';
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
import {
  annotationHostFiles,
  takeAnnotationHostFiles,
  type AnnotationFileRoot,
} from './paths';
import { readAnnotationStateText } from './state-file';

export {
  activateFileAnnotationsOwnerFlip,
  opensFileAnnotationWrites,
} from './owner-flip-activation';
export { isDaemonAnnotationsWriter } from './daemon-writer-row';

export const CORE_ANNOTATION_READ_CALLER_GRANTS = [
  ANNOTATION_GRANTS.read,
] as const;

export const CORE_ANNOTATION_WRITE_CALLER_GRANTS = [
  ANNOTATION_GRANTS.write,
] as const;

export interface DaemonAnnotationReadHostOptions {
  dataRoot: string;
  platform: PlatformOperatingSystem;
  resolveScope: FilesystemScopeResolver;
  writeOwnership?: readonly StorageOwnershipRow[];
  writesOpen?: () => boolean;
  bots?: DaemonBotAnnotationPorts;
}

export interface DaemonBotAnnotationPorts {
  home(projectId: string): Promise<string | null>;
  olderAppWrites(): Promise<boolean>;
}

export type DaemonAnnotationReadHost = (
  scope: AnnotationScope,
) => Promise<AnnotationOperationsHost>;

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

function olderAppOpen(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      "An older version of the app is open and still saves this Bot's comments. Close it, then try again.",
    retry: { kind: 'never' },
  });
}

async function leftToDaemon(statePath: string): Promise<boolean> {
  const text = await readAnnotationStateText(statePath);
  if (text === null) return false;
  try {
    const state: unknown = JSON.parse(text);
    return (
      typeof state === 'object' &&
      state !== null &&
      Reflect.get(state, 'version') === 2
    );
  } catch {
    return false;
  }
}

export function createDaemonAnnotationReadHost(
  options: DaemonAnnotationReadHostOptions,
): DaemonAnnotationReadHost {
  const { dataRoot, platform, resolveScope, writeOwnership, writesOpen, bots } =
    options;
  const hostOf = async (
    parts: readonly string[],
    catalog: readonly AnnotationFileRoot[],
    admitFile?: (statePath: string) => Promise<void>,
  ): Promise<AnnotationOperationsHost> => {
    if (writeOwnership && !(await confinedBelow(dataRoot, parts)))
      throw unavailable('state path');
    const statePath = join(dataRoot, ...parts);
    const roots = await projectAnnotationRoots(catalog, dataRoot, platform);
    return {
      engine: createFileAnnotationEngine({
        statePath: () => statePath,
        dataRoot: () => dataRoot,
        platform,
        ...(writeOwnership && {
          stateVersion: 2,
          admitWrite: async () => {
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
            await admitFile?.(statePath);
          },
        }),
      }),
      roots: () => Promise.resolve(roots),
      isWritable: () => writeOwnership !== undefined,
    };
  };
  const botHost = async (
    { projectId, worktreeId }: AnnotationScope,
    ports: DaemonBotAnnotationPorts,
  ): Promise<AnnotationOperationsHost> => {
    let home: string | null;
    try {
      home = await ports.home(projectId);
    } catch (error) {
      throw unavailable('scope', error);
    }
    if (home === null) throw unavailable('scope');
    return hostOf(
      [
        'app-workspaces',
        projectId,
        'worktree-data',
        worktreeId,
        'file-annotations.json',
      ],
      [{ id: projectId, absolutePath: home }],
      async (statePath) => {
        if (!(await leftToDaemon(statePath)) && (await ports.olderAppWrites()))
          throw olderAppOpen();
      },
    );
  };
  return async (scope) => {
    if (!isValidId(scope.projectId) || !isValidId(scope.worktreeId))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid annotation scope.',
        retry: { kind: 'never' },
      });
    if (bots && isBotProjectId(scope.projectId)) return botHost(scope, bots);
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
    const cowork =
      catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID)?.kind === 'standalone';
    const storageKey = row
      ? worktreeStorageKeyOfRow(row)
      : cowork
        ? scope.worktreeId
        : undefined;
    if (!isValidId(storageKey)) throw unavailable('state path');
    return hostOf(
      [
        'workspaces',
        scope.projectId,
        'worktree-data',
        storageKey,
        'file-annotations.json',
      ],
      catalog.roots.map((root) => ({
        id: root.id,
        absolutePath: root.absolutePath,
      })),
    );
  };
}

interface AnnotationRequest {
  readonly scope: AnnotationScope;
  readonly hostFiles?: readonly AnnotationHostFile[];
}

type AnnotationOperationsReader = <Result extends object>(
  params: AnnotationRequest,
  caller: CanopyCallerDescriptor,
  run: (
    operations: ReturnType<typeof createAnnotationOperations>,
  ) => Promise<Result>,
) => Promise<Result & { hostFiles?: AnnotationHostFile[] }>;

function annotationOperationsOf(
  host: DaemonAnnotationReadHost,
): AnnotationOperationsReader {
  return async ({ scope, hostFiles }, caller, run) => {
    if (hostFiles) {
      if (!isBotProjectId(scope.projectId) || !isDesktopPeerCaller(caller))
        throw canopyPermissionDeniedError();
      takeAnnotationHostFiles(scope, hostFiles);
    }
    const result = await run(createAnnotationOperations(await host(scope)));
    return hostFiles
      ? { ...result, hostFiles: annotationHostFiles(scope, result) }
      : result;
  };
}

export function createCoreAnnotationReadModule(
  host: DaemonAnnotationReadHost,
): RuntimeModule {
  const answer = annotationOperationsOf(host);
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
        'core.annotation.document.get': (params, { caller }) =>
          answer(params, caller, (operations) =>
            operations.getDocument(params),
          ),
        'core.annotation.thread.get': (params, { caller }) =>
          answer(params, caller, (operations) => operations.getThread(params)),
        'core.annotation.thread.list': (params, { caller }) =>
          answer(params, caller, (operations) =>
            operations.listThreads(params),
          ),
      },
      instructions: {},
      streams: {},
    },
  });
}

export function createCoreAnnotationWriteModule(
  host: DaemonAnnotationReadHost,
): RuntimeModule {
  const answer = annotationOperationsOf(host);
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
        'core.annotation.document.save': (params, { caller }) =>
          answer(params, caller, (operations) =>
            operations.saveDocument(params),
          ),
        'core.annotation.document.append': (params, { caller }) =>
          answer(params, caller, (operations) =>
            operations.appendAnnotations(params),
          ),
        'core.annotation.document.dismiss': (params, { caller }) =>
          answer(params, caller, (operations) =>
            operations.dismissAnnotation(params),
          ),
        'core.annotation.thread.reply': (params, { caller }) =>
          answer(params, caller, (operations) =>
            operations.replyToThread(params),
          ),
      },
      streams: {},
    },
  });
}
