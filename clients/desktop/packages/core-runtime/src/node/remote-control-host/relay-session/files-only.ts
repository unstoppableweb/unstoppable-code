import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
  REMOTE_FILES_ONLY_MAX_PROJECTS,
  REMOTE_FILES_ONLY_MAX_TEXT,
  REMOTE_FILES_ONLY_MAX_WORKTREES,
  type RemoteFilesOnlyFeature,
} from '@canopy/protocol/remote-control';
import { resolveCoworkWorkspaceRootName } from '../../filesystem/root-catalog';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
  readWorktreeList,
  type WorkspaceFileRead,
} from '../../workspace/read-formats';

export async function readFilesOnlyProjects(
  dataRoot: string,
  workspaceIds: readonly string[],
): Promise<RemoteFilesOnlyFeature['projects']> {
  const workspaces = join(dataRoot, 'workspaces');
  const index = readWorkspaceIndex(
    await tracked(join(workspaces, 'index.json')),
    () => undefined,
  );
  const projects: RemoteFilesOnlyFeature['projects'] = [];
  for (const workspaceId of workspaceIds) {
    if (projects.length >= REMOTE_FILES_ONLY_MAX_PROJECTS) break;
    const entries = index.entries.filter((entry) => entry.id === workspaceId);
    const entry = entries.length === 1 ? entries[0] : undefined;
    if (!entry || text(workspaceId) !== workspaceId) continue;
    const manifest = await readableManifest(
      workspaces,
      workspaceId,
      entry.type,
    );
    if (manifest === null) continue;
    const name = text(
      entry.type === 'cowork'
        ? coworkName(workspaces, workspaceId, entry.name, manifest)
        : entry.name,
    );
    if (!name) continue;
    if (entry.type === 'cowork') {
      projects.push({ id: workspaceId, name, kind: 'cowork', worktrees: [] });
      continue;
    }
    const list = readWorktreeList(
      await tracked(join(workspaces, workspaceId, 'worktrees.json')),
      workspaceId,
    );
    if (list.authority !== 'ok') continue;
    const worktrees: RemoteFilesOnlyFeature['projects'][number]['worktrees'] =
      [];
    for (const row of list.worktrees) {
      if (worktrees.length >= REMOTE_FILES_ONLY_MAX_WORKTREES) break;
      if (row.workspaceId !== undefined && row.workspaceId !== workspaceId)
        continue;
      const id = text(row.uuid);
      const worktreeName = text(row.displayName) ?? id;
      if (id && worktreeName) worktrees.push({ id, name: worktreeName });
    }
    projects.push({ id: workspaceId, name, kind: 'code', worktrees });
  }
  return projects;
}

async function readableManifest(
  workspaces: string,
  workspaceId: string,
  indexType: string,
): Promise<Record<string, unknown> | null> {
  const manifest = readWorkspaceManifest(
    await tracked(join(workspaces, workspaceId, 'workspace.json')),
  );
  if (manifest.authority !== 'ok') return null;
  const config = manifest.document;
  const type =
    config.type === undefined
      ? typeof config.repoPath === 'string'
        ? 'single-repo'
        : 'multi-repo'
      : config.type;
  if (type !== indexType) return null;
  if (config.workspaceId !== undefined && config.workspaceId !== workspaceId)
    return null;
  return config;
}

function coworkName(
  workspaces: string,
  workspaceId: string,
  indexName: string,
  manifest: Record<string, unknown>,
): string {
  const base = join(workspaces, workspaceId);
  const folder = manifest.externalPath ?? manifest.folderPath;
  let home = join(base, 'home');
  if (folder !== undefined) {
    if (
      typeof folder !== 'string' ||
      !isAbsolute(folder) ||
      folder.includes('\0')
    )
      return '';
    home = resolve(folder);
  }
  return resolveCoworkWorkspaceRootName(indexName, basename(home) || home);
}

function text(value: string): string | undefined {
  const bounded = value.trim().slice(0, REMOTE_FILES_ONLY_MAX_TEXT);
  return bounded.length > 0 ? bounded : undefined;
}

async function tracked(path: string): Promise<WorkspaceFileRead> {
  try {
    return { state: 'present', raw: await readFile(path, 'utf8') };
  } catch (error) {
    return {
      state:
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'code') === 'ENOENT'
          ? 'absent'
          : 'unreadable',
    };
  }
}
