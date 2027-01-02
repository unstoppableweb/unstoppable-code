import { basename, join } from 'node:path';
import {
  WORKER_FILESYSTEM_GRANTS,
  type CoreWorkspaceCoworkFileIndexGetResult as Result,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext as Context } from '../../runtime/types';
import {
  deferIgnoredDirectories,
  readIgnoredPathMatcher,
  walkFileIndex,
  type FilesystemSearchInputs,
} from '../filesystem/file-search';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { readNodeW5File } from '../w5/file-store';
import { createFileIndexPages } from './baseline-file-index';
import type { WorkspaceConfigNormalizer } from './workspace-config-normalizer';

type Repo = Result['repos'][number];

export interface CoworkFileIndexPorts {
  readonly folder: (workspaceId: string) => Promise<string>;
  readonly inputs: (
    signal: AbortSignal,
  ) => Promise<Pick<FilesystemSearchInputs, 'matcher'>>;
}

export function createCoworkFolderReader(options: {
  readonly dataRoot: string;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
}): (workspaceId: string) => Promise<string> {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: { read: readNodeW5File },
  });
  const index = readers.index(() => undefined);
  const manifests = readers.manifest();
  return async (workspaceId) => {
    const home = join(workspacesRoot, workspaceId, 'home');
    const listed = await index.read();
    if (
      listed.authority === 'unreadable' ||
      !listed.entries.some(({ id }) => id === workspaceId)
    )
      return home;
    const detail = options.normalizer.normalizeWorkspaceConfig(
      await manifests.read(workspaceId),
    );
    return (detail.authority === 'ok' && detail.config.externalPath) || home;
  };
}

export function createCoworkFileIndexHandler(
  ports: CoworkFileIndexPorts,
  limits: { pageFiles?: number; pageBytes?: number } = {},
): (
  params: { workspaceId: string; cursor?: string },
  context: Context,
) => Promise<Result> {
  const pages = createFileIndexPages<Repo>(limits);
  return async ({ workspaceId, cursor }, context) => {
    if (!context.caller.grants.includes(WORKER_FILESYSTEM_GRANTS.read))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Effective grants do not authorize the operation.',
        retry: { kind: 'never' },
      });
    if (cursor !== undefined) return pages.next(context, workspaceId, cursor);
    const root = await ports.folder(workspaceId);
    const { matcher } = await ports.inputs(context.signal);
    const isIgnored = await readIgnoredPathMatcher(null);
    const walked = await walkFileIndex(
      { absolutePath: root, excludedDescendantRoots: [] },
      { matcher: deferIgnoredDirectories(matcher, isIgnored) },
    );
    const repo: Repo = {
      repoId: 'cowork',
      repoName: basename(root),
      absolutePath: root,
      rootKind: 'standalone',
      files: walked.files.map(({ relativePath, filename, absolutePath }) => ({
        relativePath,
        filename,
        absolutePath,
        isIgnored: isIgnored(relativePath),
      })),
    };
    return pages.first(context, workspaceId, [repo]);
  };
}
