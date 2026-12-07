import { readFile } from 'node:fs/promises';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import {
  createWorkspaceConfigNormalizer,
  type WorkspaceConfigNormalizer,
} from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  findExistingProjectConfigFile,
  getProjectConfigFileCandidates,
  isChatTabPluginSelections,
  normalizeHookInputMap,
  normalizePluginSelections,
  readCanopyJson,
  validateCanopyJson,
} from '@canopy/desktop-shared/node/lib/canopy-json';

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/**
 * CAN-7973: the daemon answers canopy.json reads with desktop-shared's own
 * functions, under the scoped lint exception for this file and the
 * daemon-desktop-shared-closure ratchet. When canopy-json moves to
 * @canopy/protocol, this import switches and both go away.
 */
export const desktopSharedCanopyJsonSource: CanopyJsonSourcePort = {
  candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
  async read(dirPath) {
    const path = (await findExistingProjectConfigFile(dirPath)) ?? '';
    try {
      const file = await readCanopyJson(dirPath);
      return file === null
        ? { kind: 'missing' }
        : { kind: 'valid', path, file };
    } catch (error) {
      return {
        kind: 'invalid',
        path,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  },
  async readCandidate(filePath) {
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if (isMissingFile(error)) return { kind: 'missing' };
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    return { kind: 'present', file: validateCanopyJson(parsed, filePath) };
  },
  repoEntry: (rootFile, repoId) =>
    rootFile.repos?.find((repo) => repo.id === repoId),
};

/**
 * CAN-8809: the manifest normalizer Electron main reads with, composed from
 * the same desktop-shared normalizers under this file's exception.
 */
export const desktopSharedWorkspaceConfigNormalizer: WorkspaceConfigNormalizer =
  createWorkspaceConfigNormalizer({
    normalizeHookInputMap,
    normalizePluginSelections,
    isChatTabPluginSelections,
  });

/**
 * CAN-4413: the hook normalizer the hosted hook settings save reads and binds
 * with, the same desktop-shared function under this file's exception.
 */
export const desktopSharedHookNormalizer = normalizeHookInputMap;
