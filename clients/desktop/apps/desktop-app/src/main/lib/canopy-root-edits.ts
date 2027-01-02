import { lstat, readFile, readlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  gitignoreTextWithReposEntry,
  workspaceRootRepairManifest,
} from '@canopy/core-runtime/node/workspace/root-files';
import {
  getCanopyJsonPath,
  readCanopyJson,
  validateCanopyJson,
} from './canopy-json';
import { readCommittedText, type UncommittedPath } from './git';
import { readWorkspaceConfig } from './workspace-persistence';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';

interface ProjectRoot {
  path: string;
  repoPath: string;
  workspaceId: string;
}

async function repairedConfigText(root: ProjectRoot): Promise<string> {
  const reference = await resolveWorkspaceReferenceRepoPath(root.repoPath);
  const manifest =
    (await readCanopyJson(reference).catch(() => null)) ??
    workspaceRootRepairManifest(
      (await readWorkspaceConfig(root.workspaceId)).repos,
    );
  const validated = validateCanopyJson(manifest, getCanopyJsonPath(root.path));
  return `${JSON.stringify(validated, null, 2)}\n`;
}

async function repairedText(
  root: ProjectRoot,
  change: UncommittedPath,
): Promise<string | null> {
  if (change.path === '.gitignore')
    return gitignoreTextWithReposEntry(
      change.state === '??'
        ? ''
        : await readCommittedText(root.path, '.gitignore'),
    );
  if (change.path === basename(getCanopyJsonPath(root.path)))
    return repairedConfigText(root);
  if (change.path === 'AGENTS.md' && change.state === '??')
    return readCommittedText(root.path, 'CLAUDE.md');
  return null;
}

export async function isCanopyRootEdit(
  root: ProjectRoot,
  change: UncommittedPath,
): Promise<boolean> {
  if (change.state !== '??' && change.state !== ' M') return false;
  try {
    const file = join(root.path, change.path);
    const stats = await lstat(file);
    if (stats.isSymbolicLink())
      return (
        change.path === 'AGENTS.md' &&
        change.state === '??' &&
        (await readlink(file)) === 'CLAUDE.md'
      );
    if (!stats.isFile()) return false;
    const text = await repairedText(root, change);
    return text !== null && (await readFile(file)).equals(Buffer.from(text));
  } catch {
    return false;
  }
}
