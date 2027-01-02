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

const EXCLUDE_FILES = new Set(['metadata.json']);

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

async function sweepStaleStaging(sourceDir: string): Promise<void> {
  const names = await fsp.readdir(sourceDir).catch((): string[] => []);
  for (const name of names) {
    if (!name.startsWith('.install-')) continue;
    const stagingRoot = path.join(sourceDir, name);
    try {
      const { mtimeMs } = await fsp.stat(stagingRoot);
      if (Date.now() - mtimeMs < STALE_STAGING_MS) continue;
      const previousMissing = await fsp
        .lstat(path.join(stagingRoot, 'previous'))
        .then(
          () => false,
          (error: unknown) =>
            isErrnoException(error) && error.code === 'ENOENT',
        );
      if (previousMissing)
        await fsp.rm(stagingRoot, { recursive: true, force: true });
    } catch {}
  }
}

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
    readonly signal?: AbortSignal;
    readonly beforeCommit?: () => void;
  } = {},
): Promise<'installed' | 'kept'> {
  const sanitized = sanitizeName(skill.name);
  const skillDir = path.join(sourceDir, sanitized);

  if (!isPathInside(sourceDir, skillDir)) {
    throw new Error(`Unsafe skill directory path: ${skillDir}`);
  }

  await sweepStaleStaging(sourceDir);
  fs.mkdirSync(sourceDir, { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(sourceDir, '.install-'));
  const stagedSkillDir = path.join(stagingRoot, 'next');
  const backupDir = path.join(stagingRoot, 'previous');
  let retainBackup = false;
  try {
    fs.mkdirSync(stagedSkillDir);
    const prefix = skill.sourcePath === '.' ? '' : skill.sourcePath + '/';
    const skillFiles = treeEntries.filter((entry) => {
      if (entry.type !== 'blob') return false;
      if (prefix && !entry.path.startsWith(prefix)) return false;
      if (!prefix && entry.path.includes('/')) {
        return true;
      }
      return true;
    });

    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    for (const fileEntry of skillFiles) {
      const relativePath = prefix
        ? fileEntry.path.substring(prefix.length)
        : fileEntry.path;

      const fileName = path.basename(relativePath);
      const dirName = path.dirname(relativePath);
      if (isExcluded(fileName, false)) continue;
      if (dirName.split('/').some((segment) => isExcluded(segment, true))) {
        continue;
      }

      const targetPath = path.join(stagedSkillDir, relativePath);
      if (!isPathInside(stagedSkillDir, targetPath)) continue;

      const parentDir = path.dirname(targetPath);
      fs.mkdirSync(parentDir, { recursive: true });

      signal?.throwIfAborted();
      const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${fileEntry.path}`;
      const content = await httpsGetBuffer(rawUrl, { headers });
      fs.writeFileSync(targetPath, content);
    }
    signal?.throwIfAborted();
    const hadExisting =
      fs.lstatSync(skillDir, { throwIfNoEntry: false }) !== undefined;
    if (keepExisting && hadExisting) return 'kept';
    beforeCommit?.();
    if (hadExisting) fs.renameSync(skillDir, backupDir);
    try {
      fs.renameSync(stagedSkillDir, skillDir);
    } catch (error) {
      if (hadExisting) {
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

export function resolveDiscoveredSkill<T extends { readonly name: string }>(
  skills: readonly T[],
  requested: string,
): T | 'not_found' | 'ambiguous' {
  const folder = sanitizeName(requested);
  const matches = skills.filter((skill) => sanitizeName(skill.name) === folder);
  if (matches.length > 1) return 'ambiguous';
  return matches[0] ?? 'not_found';
}
