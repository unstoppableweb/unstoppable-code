import { readFile } from 'node:fs/promises';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { W5CanopyJsonWritePort } from '@canopy/core-runtime/node/w5/workspace-metadata/type-convert';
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
  writeCanopyJson,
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

/**
 * CAN-9912: the plugin-selections normalizer the hosted Cowork settings save
 * uses for preset-derived `defaultPluginSelections`, under this file's exception.
 */
export const desktopSharedPluginSelectionsNormalizer =
  normalizePluginSelections;

/**
 * CAN-9912: the source repository's `canopy.json` as the conversion to
 * single-repo reads and rewrites it, with the same desktop-shared functions
 * Electron main's conversion uses, under this file's exception: an invalid
 * file throws, and the write validates, refuses a symbolic link and keeps the
 * existing candidate's name.
 */
export const desktopSharedCanopyJsonWriter: W5CanopyJsonWritePort = {
  async read(repoPath) {
    const file = await readCanopyJson(repoPath);
    return file === null ? null : { ...file };
  },
  async write(repoPath, file) {
    await writeCanopyJson(repoPath, validateCanopyJson(file, repoPath));
  },
};
