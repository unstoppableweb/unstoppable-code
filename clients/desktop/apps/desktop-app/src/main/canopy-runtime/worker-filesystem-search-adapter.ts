import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import {
  FILESYSTEM_SEARCH_REMOTE_DEVICE_MAX_WALKS,
  filesystemSearchError,
  type FilesystemSearchEngine,
  type FilesystemSearchPage,
} from '@canopy/core-runtime/node';
import {
  createFileIndexingMatchPolicy,
  hostPlatformOperatingSystem,
} from '@canopy/core-platform';
import type {
  CanopyQueryHandlerMap,
  WorkerFilesystemSearchResult,
} from '@canopy/protocol/canopy-core';
import type { FileIndexingPreferences } from '@canopy/protocol/file-indexing';
import {
  getFileBrowserRoots,
  type FileBrowserRoot,
  type FileBrowserRootsResult,
} from '../lib/file-browser-roots';
import {
  buildFileExplorerGlobMatcher,
  buildFileGlobMatcher,
} from '../lib/file-glob-matcher';
import { listIgnoredPathEntries } from '../lib/git';
import { readPreferencesFile } from '../lib/preferences-store';
import { validateId } from '../lib/validation';
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from './desktop-ipc-caller';
import { RENDERER_RELAY_LIMITS } from './renderer-relay/relay';
import {
  requireDesktopScope,
  translateFilesServiceError,
} from './worker-filesystem-adapter';

export interface WorkerFilesystemSearchServices {
  getFileBrowserRoots(
    projectId: string,
    worktreeId: string,
  ): Promise<FileBrowserRootsResult>;
  readFileIndexingPreferences(): Promise<FileIndexingPreferences>;
  listIgnoredPathEntries(root: string, signal?: AbortSignal): Promise<string[]>;
}

export const REMOTE_SEARCHES_IN_FLIGHT = 2;

function busy(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'resource_exhausted',
    message: 'Too many searches are running for this device. Try again.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

export const DEFAULT_FILE_SEARCH_SERVICES: WorkerFilesystemSearchServices = {
  getFileBrowserRoots,
  readFileIndexingPreferences: async () =>
    (await readPreferencesFile()).fileIndexing,
  listIgnoredPathEntries,
};

export interface WorkerFilesystemSearchProjection {
  root(
    projectId: string,
    worktreeId: string,
    fileRootId: string,
  ): { root: FileBrowserRoot; fileIndexing: FileIndexingPreferences } | null;
  capture(page: FilesystemSearchPage): void;
}

export interface WorkerFilesystemSearchAdapterOptions {
  engine: FilesystemSearchEngine;
  services?: WorkerFilesystemSearchServices;
  projection?: WorkerFilesystemSearchProjection;
}

type WorkerFilesystemSearchHandlerMap = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  'worker.filesystem.search'
>;

function toSearchError(error: unknown): unknown {
  if (
    error instanceof CanopyOperationError &&
    (error.payload.code === undefined ||
      error.payload.code.startsWith('worker.filesystem.search.'))
  )
    return error;
  const translated = translateFilesServiceError(error);
  return new CanopyOperationError(
    translated.payload,
    translated.runtimeCause ?? error,
  );
}

export function createWorkerFilesystemSearchAdapter(
  options: WorkerFilesystemSearchAdapterOptions,
): WorkerFilesystemSearchHandlerMap {
  const services = options.services ?? DEFAULT_FILE_SEARCH_SERVICES;
  const policy = createFileIndexingMatchPolicy(hostPlatformOperatingSystem());
  const running = new Map<string, number>();
  return {
    'worker.filesystem.search': async (
      params,
      context,
    ): Promise<WorkerFilesystemSearchResult> => {
      const owner = context.caller.principalId;
      let counted = false;
      try {
        const { projectId, worktreeId } = requireDesktopScope(params.scope);
        validateId(projectId, 'projectId');
        validateId(worktreeId, 'worktreeId');
        const projected = options.projection?.root(
          projectId,
          worktreeId,
          params.fileRootId,
        );
        const remote =
          !projected && owner.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX);
        if (remote) {
          const inFlight = running.get(owner) ?? 0;
          if (inFlight >= REMOTE_SEARCHES_IN_FLIGHT) throw busy();
          running.set(owner, inFlight + 1);
          counted = true;
        }
        const deadlineAt =
          context.metadata.deadlineAt === undefined
            ? undefined
            : Date.parse(context.metadata.deadlineAt);
        const page = await options.engine.search(params, {
          resolve: async () => {
            const root =
              projected?.root ??
              (
                await services.getFileBrowserRoots(projectId, worktreeId)
              ).roots.find((entry) => entry.repoId === params.fileRootId);
            if (!root) throw filesystemSearchError('notFound');
            const fileIndexing =
              projected?.fileIndexing ??
              (await services.readFileIndexingPreferences());
            return {
              root: {
                id: root.repoId,
                absolutePath: root.absolutePath,
                gitAware: root.gitAware,
                excludedDescendantRoots: root.excludedDescendantRoots,
              },
              inputs: {
                matcher:
                  params.purpose === 'file-explorer'
                    ? buildFileExplorerGlobMatcher()
                    : buildFileGlobMatcher(fileIndexing),
                policy,
                listIgnoredPathEntries: (path): Promise<string[]> =>
                  services.listIgnoredPathEntries(path, context.signal),
              },
            };
          },
          ...(!projected && {
            maxResultBytes: RENDERER_RELAY_LIMITS.maxReplyBytes,
          }),
          signal: context.signal,
          ...(deadlineAt !== undefined && { deadlineAt }),
          owner,
          ...(remote && {
            maxOwnerWalks: FILESYSTEM_SEARCH_REMOTE_DEVICE_MAX_WALKS,
          }),
        });
        options.projection?.capture(page);
        return page.result;
      } catch (error) {
        throw toSearchError(error);
      } finally {
        if (counted) {
          const left = (running.get(owner) ?? 1) - 1;
          if (left > 0) running.set(owner, left);
          else running.delete(owner);
        }
      }
    },
  };
}
