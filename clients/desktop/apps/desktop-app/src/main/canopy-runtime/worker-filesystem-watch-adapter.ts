import { watch } from 'node:fs';
import { lstat } from 'node:fs/promises';
import {
  createFilesystemWatchRegistry,
  createWorkerFilesystemWatchHandler,
  filesystemWatchError,
  type FilesystemNativeWatch,
  type FilesystemWatchResolutionPort,
  type FilesystemWatchTarget,
  type FilesystemWatchUnavailablePolicy,
  type WorkerFilesystemWatchHandler,
} from '@canopy/core-runtime/node';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import {
  getFileBrowserRoots,
  type FileBrowserRoot,
  type FileBrowserRootsResult,
} from '../lib/file-browser-roots';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkspaceWorktreeDir } from '../lib/paths';
import { validateId } from '../lib/validation';
import {
  isWatchFallbackError,
  warnWatchUnavailableOnce,
} from '../lib/worktree-watch-recovery';
import {
  requireDesktopScope,
  translateFilesServiceError,
  WorkerFilesystemAdapterError,
} from './worker-filesystem-adapter';

export interface WorkerFilesystemWatchServices {
  getFileBrowserRoots(
    projectId: string,
    worktreeId: string,
  ): Promise<FileBrowserRootsResult>;
  getGitHeadPath(repoPath: string): Promise<string>;
  isGitCheckout(path: string): Promise<boolean>;
  findRepositoryCheckoutPath(
    projectId: string,
    worktreeId: string,
    name: string,
  ): Promise<string | null>;
}

export interface WorkerFilesystemWatchAdapterOptions {
  onAttached: (context: CanopyHandlerContext) => void;
  onAttachFailed: (context: CanopyHandlerContext, error: unknown) => void;
}

export interface WorkerFilesystemWatchAdapter {
  handlers: { 'worker.filesystem.watch': WorkerFilesystemWatchHandler };
}

const services: WorkerFilesystemWatchServices = {
  getFileBrowserRoots,
  getGitHeadPath: async (repoPath) => {
    const git = await import('../lib/git');
    return (await git.getGitHeadWatchState(repoPath)).headPath;
  },
  isGitCheckout: async (path) => (await import('../lib/git')).isGitRepo(path),
  findRepositoryCheckoutPath: async (projectId, worktreeId, name) => {
    if (name === WORKSPACE_ROOT_REPO_ID) return null;
    const { listWorkspaceWorktreeRepoEntries } =
      await import('../lib/worktree-repo-entries');
    const entries = await listWorkspaceWorktreeRepoEntries(
      projectId,
      getWorkspaceWorktreeDir(projectId, worktreeId),
    ).catch(() => []);
    return entries.find((entry) => entry.repoId === name)?.repoPath ?? null;
  },
};

function toOperationError(error: unknown): unknown {
  if (error instanceof CanopyOperationError) return error;
  const translated =
    error instanceof WorkerFilesystemAdapterError
      ? error
      : translateFilesServiceError(error);
  return new CanopyOperationError(
    translated.payload,
    translated.runtimeCause ?? error,
  );
}

function createWorkerFilesystemWatchPort(): FilesystemWatchResolutionPort {
  const inflightRoots = new Map<string, Promise<FileBrowserRootsResult>>();
  const readRoots = (
    projectId: string,
    worktreeId: string,
  ): Promise<FileBrowserRootsResult> => {
    const key = `${projectId}/${worktreeId}`;
    const existing = inflightRoots.get(key);
    if (existing) return existing;
    const read = services.getFileBrowserRoots(projectId, worktreeId);
    inflightRoots.set(key, read);
    const forget = (): void => {
      if (inflightRoots.get(key) === read) inflightRoots.delete(key);
    };
    read.then(forget, forget);
    return read;
  };

  const resolveGitHeadCheckout = async (
    projectId: string,
    worktreeId: string,
    roots: readonly FileBrowserRoot[],
    visible: FileBrowserRoot | undefined,
    fileRootId: string,
  ): Promise<string> => {
    if (visible?.gitAware) return visible.absolutePath;
    const multiRepo = roots.some((root) => root.rootKind === 'workspace-root');
    const candidate =
      visible?.rootKind === 'workspace-root'
        ? visible.absolutePath
        : multiRepo
          ? await services.findRepositoryCheckoutPath(
              projectId,
              worktreeId,
              fileRootId,
            )
          : null;
    if (candidate !== null && (await services.isGitCheckout(candidate)))
      return candidate;
    if (!visible) throw filesystemWatchError('notFound');
    throw filesystemWatchError(
      'invalidState',
      'Only a Git-aware root has a HEAD to watch.',
    );
  };

  const resolveTarget = async (
    request: Parameters<FilesystemWatchResolutionPort['resolveWatchTarget']>[0],
  ): Promise<FilesystemWatchTarget> => {
    if (request.subject !== 'gitHead')
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Only core-daemon watches project files.',
        retry: { kind: 'never' },
      });
    const { projectId, worktreeId } = requireDesktopScope(request.scope);
    validateId(projectId, 'projectId');
    validateId(worktreeId, 'worktreeId');
    const { roots } = await readRoots(projectId, worktreeId);
    const visible = roots.find((root) => root.repoId === request.fileRootId);
    const checkoutPath = await resolveGitHeadCheckout(
      projectId,
      worktreeId,
      roots,
      visible,
      request.fileRootId,
    );
    try {
      return {
        kind: 'gitHead',
        headPath: await services.getGitHeadPath(checkoutPath),
      };
    } catch (error) {
      throw filesystemWatchError(
        'invalidState',
        'The root has no readable Git HEAD.',
        error,
      );
    }
  };

  return {
    resolveWatchTarget: async (request): Promise<FilesystemWatchTarget> => {
      try {
        return await resolveTarget(request);
      } catch (error) {
        throw toOperationError(error);
      }
    },
  };
}

const nodeWatch: FilesystemNativeWatch = (path, options, listener) =>
  watch(path, options, listener);

const WORKTREE_WATCH_UNAVAILABLE: FilesystemWatchUnavailablePolicy = {
  matches: isWatchFallbackError,
  report: (error) => {
    logMainProcessWarn('Worktree branch watch unavailable', {
      error: String(error),
    });
    warnWatchUnavailableOnce(error);
  },
};

export function createWorkerFilesystemWatchAdapter(
  options: WorkerFilesystemWatchAdapterOptions,
): WorkerFilesystemWatchAdapter {
  const registry = createFilesystemWatchRegistry({
    watch: nodeWatch,
    lstat,
    unavailable: WORKTREE_WATCH_UNAVAILABLE,
  });
  const handler = createWorkerFilesystemWatchHandler({
    registry,
    port: createWorkerFilesystemWatchPort(),
    onAttached: options.onAttached,
    onAttachFailed: options.onAttachFailed,
  });
  return { handlers: { 'worker.filesystem.watch': handler } };
}
