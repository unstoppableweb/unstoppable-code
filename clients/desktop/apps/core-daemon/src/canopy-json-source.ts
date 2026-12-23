import { lstat, mkdir, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type {
  CanopyJsonScriptsView,
  CanopyJsonSourcePort,
} from '@canopy/core-runtime/node/script/canopy-json-port';
import type { W5CanopyJsonWritePort } from '@canopy/core-runtime/node/w5/workspace-metadata/type-convert';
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

/** Whether an entry sits at `path`, which read as absent. */
async function isDanglingLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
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
 * CAN-9910: bounded, nonblocking, no-symlink canopy.json reader for
 * `core.initiatedWork.source.{get,list}` so repository-controlled config files
 * (symlinks, FIFOs, devices, or oversized files) cannot stall or exhaust the
 * shared daemon. Refused entries are marked `unsafe: true` so the daemon
 * returns a typed refusal and desktop does not repeat the unsafe read.
 */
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

/**
 * CAN-10760 R7a: canopy.json as the approval rules read it, now on every tool
 * check of a daemon chat turn. Bounded and nonblocking as
 * {@link daemonHookCanopyJsonSource}, so a repository can't stall or exhaust
 * the shared daemon with a device or a huge file. A link to a regular file is
 * still followed, so its committed denies keep applying. A file that is there
 * but can't be read, a dangling link or a folder that can't be searched is
 * `invalid`, never `missing`: it may hide a deny.
 */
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

/** Parses already-read, confined `canopy.json` bytes with desktop-shared's validator. */
export function parseDesktopSharedCanopyJson(
  raw: string,
  filePath: string,
): CanopyJsonScriptsView {
  return parseCanopyJson(raw, filePath);
}

/** The brand's project config file name at `root` (CAN-9604), for repair's messages (CAN-10303). */
export function desktopSharedConfigFileName(root: string): string {
  return basename(getCanopyJsonPath(root));
}

/** The file the shared writer writes at `root`: its existing candidate, else the primary name (CAN-10303). */
async function desktopSharedConfigWritePath(root: string): Promise<string> {
  return (await findExistingProjectConfigFile(root)) ?? getCanopyJsonPath(root);
}

/**
 * CAN-10303: the project config as the daemon's worktree repair reads and
 * writes it in a worktree root or reference repository. Parsing, validation,
 * the candidate's name and the link refusal are desktop-shared's, as
 * `desktopSharedCanopyJsonWriter` has them. The file is opened once, without
 * blocking, through regular-file-io: a FIFO, socket or device there, even
 * one swapped in after the name was found, fails at once, and a read is
 * bounded.
 */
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
