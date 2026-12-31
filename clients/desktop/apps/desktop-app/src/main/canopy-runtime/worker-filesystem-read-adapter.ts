import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import {
  filesystemFileReadError,
  readFilesystemFile,
  resolveFilesystemLink,
  type FilesystemFileRead,
  type FilesystemLinkBase,
  type FilesystemLinkResolved,
} from '@canopy/core-runtime/node';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  CanopyQueryHandlerMap,
  CanopyWorkspaceScope,
  WorkerFilesystemFileReadResult,
  WorkerFilesystemLinkResolveResult,
} from '@canopy/protocol/canopy-core';
import {
  getFileBrowserRoots,
  type FileBrowserRootsResult,
} from '../lib/file-browser-roots';
import { validateId } from '../lib/validation';
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from './desktop-ipc-caller';
import {
  requireDesktopScope,
  translateFilesServiceError,
} from './worker-filesystem-adapter';

export interface WorkerFilesystemReadServices {
  getFileBrowserRoots(
    projectId: string,
    worktreeId: string,
  ): Promise<FileBrowserRootsResult>;
}

export interface WorkerFilesystemReadProjection {
  roots(projectId: string, worktreeId: string): FileBrowserRootsResult | null;
  capture(read: FilesystemFileRead): void;
  linkHostBase?(): string | null;
  captureLink?(resolved: FilesystemLinkResolved): void;
}

export interface WorkerFilesystemReadAdapterOptions {
  services?: WorkerFilesystemReadServices;
  projection?: WorkerFilesystemReadProjection;
}

type WorkerFilesystemReadHandlerMap = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  'worker.filesystem.file.read' | 'worker.filesystem.link.resolve'
>;

export const DEFAULT_FILE_READ_SERVICES: WorkerFilesystemReadServices = {
  getFileBrowserRoots,
};

export const LEGACY_FILE_CONTENT_MAX_BYTES = 5 * 1024 * 1024;

function toFilesystemReadError(
  error: unknown,
  namespace: 'file' | 'link',
): unknown {
  if (
    error instanceof CanopyOperationError &&
    (error.payload.code === undefined ||
      error.payload.code.startsWith(`worker.filesystem.${namespace}.`))
  )
    return error;
  const translated = translateFilesServiceError(error);
  return new CanopyOperationError(
    translated.payload,
    translated.runtimeCause ?? error,
  );
}

export function createWorkerFilesystemReadAdapter(
  options: WorkerFilesystemReadAdapterOptions = {},
): WorkerFilesystemReadHandlerMap {
  const services = options.services ?? DEFAULT_FILE_READ_SERVICES;
  const readAdapterRoots = async (
    scope: CanopyWorkspaceScope,
  ): Promise<FileBrowserRootsResult> => {
    const { projectId, worktreeId } = requireDesktopScope(scope);
    validateId(projectId, 'projectId');
    validateId(worktreeId, 'worktreeId');
    return (
      options.projection?.roots(projectId, worktreeId) ??
      (await services.getFileBrowserRoots(projectId, worktreeId))
    );
  };
  return {
    'worker.filesystem.file.read': async (
      params,
    ): Promise<WorkerFilesystemFileReadResult> => {
      try {
        const { roots } = await readAdapterRoots(params.scope);
        const read = await readFilesystemFile({
          roots: roots.map((root) => ({
            id: root.repoId,
            absolutePath: root.absolutePath,
          })),
          fileRootId: params.fileRootId,
          relativePath: params.relativePath,
          maxBytes: params.maxBytes,
        });
        options.projection?.capture(read);
        return read.result;
      } catch (error) {
        throw toFilesystemReadError(error, 'file');
      }
    },
    'worker.filesystem.link.resolve': async (
      params,
      context,
    ): Promise<WorkerFilesystemLinkResolveResult> => {
      try {
        const { roots } = await readAdapterRoots(params.scope);
        context.signal.throwIfAborted();
        const hostBase = options.projection?.linkHostBase?.() ?? null;
        const base: FilesystemLinkBase | undefined = params.base
          ? { kind: 'root', ...params.base }
          : hostBase !== null
            ? { kind: 'host', absolutePath: hostBase }
            : undefined;
        const resolved = await resolveFilesystemLink({
          roots: roots.map((root) => ({
            id: root.repoId,
            name: root.repoName,
            absolutePath: root.absolutePath,
          })),
          mode: params.mode,
          href: params.href,
          ...(base && { base }),
          spelledInsideRootsOnly: context.caller.principalId.startsWith(
            REMOTE_DEVICE_PRINCIPAL_PREFIX,
          ),
          signal: context.signal,
        });
        options.projection?.captureLink?.(resolved);
        return resolved.result;
      } catch (error) {
        throw toFilesystemReadError(error, 'link');
      }
    },
  };
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

function inside(path: string, root: string): boolean {
  return (
    path === root ||
    path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
  );
}

export async function resolveLegacyFileReadIdentity(
  roots: FileBrowserRootsResult,
  absolutePath: string,
): Promise<{ fileRootId: string; relativePath: string } | null> {
  let target: string;
  try {
    target = await realpath(absolutePath);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
  let owner: { fileRootId: string; relativePath: string } | null = null;
  let ownerDepth = -1;
  let isRoot = false;
  for (const root of roots.roots) {
    let resolvedRoot: string;
    try {
      resolvedRoot = await realpath(root.absolutePath);
    } catch {
      continue;
    }
    if (!inside(target, resolvedRoot)) continue;
    if (target === resolvedRoot) {
      isRoot = true;
      continue;
    }
    if (resolvedRoot.length > ownerDepth) {
      ownerDepth = resolvedRoot.length;
      owner = {
        fileRootId: root.repoId,
        relativePath: relative(resolvedRoot, target).split(sep).join('/'),
      };
    }
  }
  if (owner) return owner;
  throw filesystemFileReadError(isRoot ? 'notRegularFile' : 'outsideRoots');
}
