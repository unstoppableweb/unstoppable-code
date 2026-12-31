import { realpath } from 'node:fs/promises';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import {
  COWORK_MANAGED_DIR_NAME_PATTERN,
  resolveFilesystemScopeOwner,
  type FilesystemReadOperation,
  type FilesystemScopeDependencies,
} from './scope-reader';

export interface FilesystemScopeResolverOptions {
  readonly canonicalDataRoot: string;
  readonly authorityId: string;
  readonly targetId: string;
  readonly coworkManagedDirName: string;
  readonly paths: FilesystemScopeDependencies['paths'];
  readonly rootIdentity: FilesystemScopeDependencies['rootIdentity'];
  readonly readFile?: FilesystemScopeDependencies['readFile'];
}

export interface FilesystemScopeResolver {
  (
    scope: CanopyWorkspaceScope,
    operation: FilesystemReadOperation,
  ): Promise<FilesystemScopeDependencies>;
  readonly coworkManagedDirName?: string;
}

export async function createFilesystemScopeResolver(
  options: FilesystemScopeResolverOptions,
): Promise<FilesystemScopeResolver> {
  const { canonicalDataRoot, authorityId, targetId, paths } = options;
  if (authorityId.trim() === '' || targetId.trim() === '')
    throw new Error('Filesystem scope authority and target are required.');
  if (!COWORK_MANAGED_DIR_NAME_PATTERN.test(options.coworkManagedDirName))
    throw new Error('The managed Cowork folder name is invalid.');
  if (
    !paths.isAbsolute(canonicalDataRoot) ||
    paths.resolve(canonicalDataRoot) !== canonicalDataRoot ||
    (await realpath(canonicalDataRoot)) !== canonicalDataRoot
  )
    throw new Error('The filesystem scope data root is not canonical.');
  const host: Omit<FilesystemScopeDependencies, 'organizationId'> = {
    dataRoot: canonicalDataRoot,
    authorityId,
    targetId,
    paths,
    coworkManagedDirName: options.coworkManagedDirName,
    rootIdentity: options.rootIdentity,
    ...(options.readFile && { readFile: options.readFile }),
  };
  const resolveScope = async (
    scope: CanopyWorkspaceScope,
    operation: FilesystemReadOperation,
  ): Promise<FilesystemScopeDependencies> => {
    const organizationId = await resolveFilesystemScopeOwner(
      scope,
      host,
      operation,
    );
    return organizationId === undefined
      ? { ...host }
      : { ...host, organizationId };
  };
  return Object.assign(resolveScope, {
    coworkManagedDirName: options.coworkManagedDirName,
  });
}
