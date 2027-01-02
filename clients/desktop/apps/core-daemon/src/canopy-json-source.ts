import { lstat, mkdir, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type {
  CanopyJsonScriptsView,
  CanopyJsonSourcePort,
} from '@canopy/core-runtime/node/script/canopy-json-port';
import { isJsonObject } from '@canopy/core-runtime/node/w5/file-store';
import type { W5CanopyJsonWritePort } from '@canopy/core-runtime/node/w5/workspace-metadata/type-convert';
import { skipsSavedApprovalRules } from '@canopy/protocol/approval-policy';
import {
  RepairFileRefusedError,
  readRegularFileIfPresent,
  writeRegularFile,
} from '@canopy/core-runtime/node/workspace/regular-file-io';
import {
  createWorkspaceConfigNormalizer,
  type WorkspaceConfigNormalizer,
} from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  findExistingProjectConfigFile,
  getCanopyJsonPath,
  getProjectConfigFileCandidates,
  isChatTabPluginSelections,
  normalizeHookInputMap,
  normalizePluginSelections,
  parseCanopyJson,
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

function isLinkLoop(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ELOOP' || error.code === 'EMLINK')
  );
}

async function isDanglingLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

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

export const daemonHookCanopyJsonSource: CanopyJsonSourcePort = {
  candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
  async read(dirPath) {
    if (dirPath === '') return { kind: 'missing' };
    for (const candidate of getProjectConfigFileCandidates(dirPath)) {
      let raw: string | null;
      try {
        raw = await readRegularFileIfPresent(candidate, { noFollow: true });
      } catch (error) {
        if (error instanceof RepairFileRefusedError || isLinkLoop(error)) {
          return {
            kind: 'invalid',
            path: candidate,
            message: 'The repository canopy.json cannot be read safely.',
            unsafe: true,
          };
        }
        return {
          kind: 'invalid',
          path: candidate,
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (raw === null) continue;
      try {
        return {
          kind: 'valid',
          path: candidate,
          file: parseCanopyJson(raw, candidate),
        };
      } catch (error) {
        return {
          kind: 'invalid',
          path: candidate,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return { kind: 'missing' };
  },
  async readCandidate(filePath) {
    const raw = await readRegularFileIfPresent(filePath, { noFollow: true });
    if (raw === null) return { kind: 'missing' };
    const parsed: unknown = JSON.parse(raw);
    return { kind: 'present', file: validateCanopyJson(parsed, filePath) };
  },
  repoEntry: (rootFile, repoId) =>
    rootFile.repos?.find((repo) => repo.id === repoId),
};

function skipsRepositoryApprovalRules(raw: string): boolean {
  const parsed: unknown = JSON.parse(raw);
  return (
    isJsonObject(parsed) &&
    isJsonObject(parsed.approvals) &&
    skipsSavedApprovalRules(parsed.approvals.rules)
  );
}

export const daemonApprovalCanopyJsonSource: CanopyJsonSourcePort = {
  ...daemonHookCanopyJsonSource,
  async read(dirPath) {
    if (dirPath === '') return { kind: 'missing' };
    for (const candidate of getProjectConfigFileCandidates(dirPath)) {
      try {
        const raw = await readRegularFileIfPresent(candidate);
        if (raw !== null)
          return {
            kind: 'valid',
            path: candidate,
            file: parseCanopyJson(raw, candidate),
            ...(skipsRepositoryApprovalRules(raw) && {
              approvalRulesSkipped: true,
            }),
          };
        if (await isDanglingLink(candidate))
          return {
            kind: 'invalid',
            path: candidate,
            message: 'The repository canopy.json links to a missing file.',
          };
      } catch (error) {
        return {
          kind: 'invalid',
          path: candidate,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return { kind: 'missing' };
  },
};

export const desktopSharedWorkspaceConfigNormalizer: WorkspaceConfigNormalizer =
  createWorkspaceConfigNormalizer({
    normalizeHookInputMap,
    normalizePluginSelections,
    isChatTabPluginSelections,
  });

export const desktopSharedHookNormalizer = normalizeHookInputMap;

export const desktopSharedPluginSelectionsNormalizer =
  normalizePluginSelections;

export const desktopSharedCanopyJsonWriter: W5CanopyJsonWritePort = {
  async read(repoPath) {
    const file = await readCanopyJson(repoPath);
    return file === null ? null : { ...file };
  },
  async write(repoPath, file) {
    await writeCanopyJson(repoPath, validateCanopyJson(file, repoPath));
  },
};

export function parseDesktopSharedCanopyJson(
  raw: string,
  filePath: string,
): CanopyJsonScriptsView {
  return parseCanopyJson(raw, filePath);
}

export function desktopSharedConfigFileNames(root: string): string[] {
  return getProjectConfigFileCandidates(root).map((path) => basename(path));
}

export function desktopSharedConfigFileName(root: string): string {
  return basename(getCanopyJsonPath(root));
}

async function desktopSharedConfigWritePath(root: string): Promise<string> {
  return (await findExistingProjectConfigFile(root)) ?? getCanopyJsonPath(root);
}

export const daemonRepairProjectConfig: W5CanopyJsonWritePort = {
  async read(root) {
    const filePath = await findExistingProjectConfigFile(root);
    if (filePath === null) return null;
    const raw = await readRegularFileIfPresent(filePath);
    return raw === null ? null : { ...parseCanopyJson(raw, filePath) };
  },
  async write(root, file) {
    const filePath = await desktopSharedConfigWritePath(root);
    const validated = validateCanopyJson(file, filePath);
    await mkdir(root, { recursive: true });
    try {
      await writeRegularFile(
        filePath,
        `${JSON.stringify(validated, null, 2)}\n`,
        { noFollow: true },
      );
    } catch (error) {
      if (isLinkLoop(error))
        throw new Error(
          `Refusing to write project config through symbolic link: ${filePath}`,
        );
      throw error;
    }
  },
};
