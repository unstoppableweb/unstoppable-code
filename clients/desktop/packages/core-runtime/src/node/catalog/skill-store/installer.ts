/**
 * Adapted from https://github.com/vercel-labs/skills
 * Original source: MIT License
 * https://github.com/vercel-labs/skills/blob/main/src/installer.ts
 */

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { AvailableSkill } from '@canopy/protocol/skills';
import { httpsGetBuffer } from './host';
import { isPathInside } from '../../path-safety';
import { isErrnoException } from '../../type-guards';

/** Files excluded during installation */
const EXCLUDE_FILES = new Set(['metadata.json']);

/**
 * Sanitize a skill name for use as a directory name.
 * Lowercases, replaces non-safe characters with hyphens, and caps at 255 chars.
 */
export function sanitizeName(name: string): string {
  const sanitized = name
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '');
  return sanitized.substring(0, 255) || 'unnamed-skill';
}

function isExcluded(name: string, isDirectory: boolean): boolean {
  return (
    EXCLUDE_FILES.has(name) ||
    name.startsWith('_') ||
    (isDirectory && name === '.git')
  );
}

interface TreeEntry {
  path: string;
  type: string;
}

const STALE_STAGING_MS = 24 * 60 * 60 * 1000;

/**
 * Remove download staging an exit left behind for more than a day. A staging
 * folder holding a `previous` copy may be the only copy of a skill, so it is
 * kept for a person to recover.
 */
async function sweepStaleStaging(sourceDir: string): Promise<void> {
  const names = await fsp.readdir(sourceDir).catch((): string[] => []);
  for (const name of names) {
    if (!name.startsWith('.install-')) continue;
    const stagingRoot = path.join(sourceDir, name);
    try {
      const { mtimeMs } = await fsp.stat(stagingRoot);
      if (Date.now() - mtimeMs < STALE_STAGING_MS) continue;
      // Only a confirmed-missing previous copy lets the staging go.
      const previousMissing = await fsp
        .lstat(path.join(stagingRoot, 'previous'))
        .then(
          () => false,
          (error: unknown) =>
            isErrnoException(error) && error.code === 'ENOENT',
        );
      if (previousMissing)
        await fsp.rm(stagingRoot, { recursive: true, force: true });
    } catch {
      // Best effort: a sweep that cannot finish must not fail the install.
    }
  }
}

/**
 * Install a skill by downloading its files from GitHub and writing them
 * to `{outputDir}/{sanitizedName}/`.
 *
 * @param owner - GitHub repo owner
 * @param repo - GitHub repo name
 * @param branch - Branch to fetch from
 * @param skill - The skill to install (with sourcePath from discovery)
 * @param treeEntries - Full tree listing from the GitHub Trees API
 * @param sourceDir - Source-specific directory (e.g. {userData}/skills/{sourceId}/)
 * @param token - GitHub auth token (optional)
 */
export async function installSkill(
  owner: string,
  repo: string,
  branch: string,
  skill: AvailableSkill,
  treeEntries: TreeEntry[],
  sourceDir: string,
  token: string | null,
  {
    keepExisting = false,
    signal,
    beforeCommit,
  }: {
    readonly keepExisting?: boolean;
    /** Checked before each download and before the swap (CAN-9910 D2e). */
    readonly signal?: AbortSignal;
    /** Called once the swap is certain to start, never after an abort. */
    readonly beforeCommit?: () => void;
  } = {},
): Promise<'installed' | 'kept'> {
  const sanitized = sanitizeName(skill.name);
  const skillDir = path.join(sourceDir, sanitized);

  if (!isPathInside(sourceDir, skillDir)) {
    throw new Error(`Unsafe skill directory path: ${skillDir}`);
  }

  // Download beside the destination. A network failure must leave the entire
  // existing install (including local-only files) untouched.
  await sweepStaleStaging(sourceDir);
  // After the sweep's await, so a concurrent uninstall cannot remove it first.
  fs.mkdirSync(sourceDir, { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(sourceDir, '.install-'));
  const stagedSkillDir = path.join(stagingRoot, 'next');
  const backupDir = path.join(stagingRoot, 'previous');
  let retainBackup = false;
  try {
    fs.mkdirSync(stagedSkillDir);
    // Find all files under this skill's source path
    const prefix = skill.sourcePath === '.' ? '' : skill.sourcePath + '/';
    const skillFiles = treeEntries.filter((entry) => {
      if (entry.type !== 'blob') return false;
      if (prefix && !entry.path.startsWith(prefix)) return false;
      if (!prefix && entry.path.includes('/')) {
        // When sourcePath is root, include all files — file-level exclusion
        // checks below (isExcluded, isPathInside) handle .git, underscored dirs, etc.
        return true;
      }
      return true;
    });

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    for (const fileEntry of skillFiles) {
      // Compute relative path within the skill directory
      const relativePath = prefix
        ? fileEntry.path.substring(prefix.length)
        : fileEntry.path;

      // Check exclusions
      const fileName = path.basename(relativePath);
      const dirName = path.dirname(relativePath);
      if (isExcluded(fileName, false)) continue;
      if (dirName.split('/').some((segment) => isExcluded(segment, true))) {
        continue;
      }

      const targetPath = path.join(stagedSkillDir, relativePath);
      if (!isPathInside(stagedSkillDir, targetPath)) continue;

      // Ensure parent directory exists
      const parentDir = path.dirname(targetPath);
      fs.mkdirSync(parentDir, { recursive: true });

      // Download and write file
      signal?.throwIfAborted();
      const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${fileEntry.path}`;
      const content = await httpsGetBuffer(rawUrl, { headers });
      fs.writeFileSync(targetPath, content);
    }
    // An abort after the last download leaves the old copy untouched.
    signal?.throwIfAborted();
    // Rule K1 (CAN-9774): in keep-existing mode the check and the rename
    // below run in one synchronous block, with no await between them, so no
    // in-app writer on this thread can publish in between. Anything already
    // at the folder, even a dangling link, is kept and never moved aside.
    const hadExisting =
      fs.lstatSync(skillDir, { throwIfNoEntry: false }) !== undefined;
    if (keepExisting && hadExisting) return 'kept';
    beforeCommit?.();
    if (hadExisting) fs.renameSync(skillDir, backupDir);
    try {
      fs.renameSync(stagedSkillDir, skillDir);
    } catch (error) {
      if (hadExisting) {
        // If restoration itself fails, keep the recoverable backup on disk.
        retainBackup = true;
        fs.renameSync(backupDir, skillDir);
        retainBackup = false;
      }
      throw error;
    }
    return 'installed';
  } finally {
    if (!retainBackup) fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

/**
 * Rule N1 (CAN-9774): the one discovery entry a requested name means: the
 * single entry whose folder name (`sanitizeName`) is the requested one's,
 * so a shared `release_notes` finds frontmatter `Release_Notes`. Two
 * entries that share a folder are ambiguous even if one matches exactly;
 * none is not found. Either is reported, never skipped.
 */
export function resolveDiscoveredSkill<T extends { readonly name: string }>(
  skills: readonly T[],
  requested: string,
): T | 'not_found' | 'ambiguous' {
  const folder = sanitizeName(requested);
  const matches = skills.filter((skill) => sanitizeName(skill.name) === folder);
  if (matches.length > 1) return 'ambiguous';
  return matches[0] ?? 'not_found';
}
