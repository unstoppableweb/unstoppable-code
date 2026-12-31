import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { IdentifierValidationError, isWorkspaceId } from '../identifiers';
import { filesystemErrorCode } from './cowork-folder';

export function coworkDerivedDir(
  dataRoot: string,
  workspaceId: string,
): string {
  return join(dataRoot, 'workspaces', workspaceId, 'derived');
}

export async function ensureCoworkDerivedDir(
  dataRoot: string,
  workspaceId: string,
): Promise<void> {
  if (!isWorkspaceId(workspaceId))
    throw new IdentifierValidationError('Invalid workspaceId');
  const derived = coworkDerivedDir(dataRoot, workspaceId);
  const workspace = dirname(derived);
  for (const directory of [dirname(workspace), workspace, derived]) {
    try {
      await mkdir(directory);
    } catch (error) {
      if (filesystemErrorCode(error) !== 'EEXIST') throw error;
      if (!(await lstat(directory)).isDirectory()) throw error;
    }
  }
}
