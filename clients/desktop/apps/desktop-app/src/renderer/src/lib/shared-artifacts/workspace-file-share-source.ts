import { useEffect, useRef, useState } from 'react';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { canShareFileAsArtifact } from '@canopy/ui-app/shared-artifacts';
import { innermostRootOf } from '@/lib/files/path-inside-root';
import { workspaceFileSourceFor } from '@/lib/files/workspace-file-source';

const ROOTS_FRESH_MS = 30_000;

interface RootsEntry {
  readonly at: number;
  readonly roots: Promise<readonly { repoId: string; absolutePath: string }[]>;
}

const rootsByWorktree = new Map<string, RootsEntry>();

const MAX_REMEMBERED_SOURCES = 256;

const rememberedSources = new Map<string, SharedArtifactSource | null>();

function remember(key: string, source: SharedArtifactSource | null): void {
  rememberedSources.delete(key);
  rememberedSources.set(key, source);
  if (rememberedSources.size <= MAX_REMEMBERED_SOURCES) return;
  const oldest = rememberedSources.keys().next();
  if (oldest.done !== true) rememberedSources.delete(oldest.value);
}

function rootsFor(projectId: string, worktreeId: string): RootsEntry['roots'] {
  const key = `${projectId}/${worktreeId}`;
  const cached = rootsByWorktree.get(key);
  if (cached !== undefined && Date.now() - cached.at < ROOTS_FRESH_MS)
    return cached.roots;
  const roots: RootsEntry['roots'] = workspaceFileSourceFor(worktreeId)
    .getFileTreeRoots({ projectId, worktreeId })
    .then(({ roots: found }) =>
      found.map((root) => ({
        repoId: root.repoId,
        absolutePath: root.absolutePath,
      })),
    )
    .catch((error: unknown) => {
      if (rootsByWorktree.get(key)?.roots === roots)
        rootsByWorktree.delete(key);
      throw error;
    });
  rootsByWorktree.set(key, { at: Date.now(), roots });
  return roots;
}

export function mayShareWorkspaceFile(
  projectId: string,
  worktreeId: string,
  path: string,
): boolean {
  return (
    workspaceFileSourceFor(worktreeId).onThisComputer &&
    canShareFileAsArtifact(path)
  );
}

export async function workspaceFileShareSource(
  projectId: string,
  worktreeId: string,
  absolutePath: string,
): Promise<SharedArtifactSource | null> {
  if (!mayShareWorkspaceFile(projectId, worktreeId, absolutePath)) return null;
  const roots = await rootsFor(projectId, worktreeId);
  const match = innermostRootOf(absolutePath, roots);
  if (match === undefined || match.relativePath === '') return null;
  return {
    type: 'workspaceFile',
    projectId,
    worktreeId,
    fileRootLocalId: match.root.repoId,
    relativePath: match.relativePath,
  };
}

export interface ChangedFileLocation {
  readonly repoId?: string;
  readonly path: string;
}

export async function changedFileShareSource(
  projectId: string,
  worktreeId: string,
  file: ChangedFileLocation,
): Promise<SharedArtifactSource | null> {
  if (!mayShareWorkspaceFile(projectId, worktreeId, file.path)) return null;
  const roots = await rootsFor(projectId, worktreeId);
  const rootId = file.repoId ?? projectId;
  const root = roots.find((candidate) => candidate.repoId === rootId);
  if (root === undefined) return null;
  const absolutePath = `${root.absolutePath.replace(/[\\/]+$/u, '')}/${file.path}`;
  return workspaceFileShareSource(projectId, worktreeId, absolutePath);
}

interface ResolvedShareSourceState {
  readonly source: SharedArtifactSource | null;
  readonly settled: boolean;
}

function useResolvedShareSourceState(
  key: string | null,
  active: boolean,
  resolve: () => Promise<SharedArtifactSource | null>,
): ResolvedShareSourceState {
  const [resolved, setResolved] = useState<{
    readonly key: string;
    readonly source: SharedArtifactSource | null;
  } | null>(null);
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  useEffect(() => {
    if (key === null || !active) return undefined;
    let current = true;
    resolveRef.current().then(
      (source) => {
        remember(key, source);
        if (current) setResolved({ key, source });
      },
      () => {
        if (current) setResolved({ key, source: null });
      },
    );
    return (): void => {
      current = false;
    };
  }, [active, key]);
  if (key === null) return { source: null, settled: true };
  if (resolved !== null && resolved.key === key)
    return { source: resolved.source, settled: true };
  return {
    source: rememberedSources.get(key) ?? null,
    settled: rememberedSources.has(key),
  };
}

export function useWorkspaceFileShareSource(
  projectId: string | undefined,
  worktreeId: string | undefined,
  absolutePath: string | null,
  enabled: boolean,
  active = true,
): SharedArtifactSource | null {
  return useWorkspaceFileShareSourceState(
    projectId,
    worktreeId,
    absolutePath,
    enabled,
    active,
  ).source;
}

export function useWorkspaceFileShareSourceState(
  projectId: string | undefined,
  worktreeId: string | undefined,
  absolutePath: string | null,
  enabled: boolean,
  active = true,
): ResolvedShareSourceState {
  const key =
    enabled &&
    projectId !== undefined &&
    worktreeId !== undefined &&
    absolutePath !== null
      ? JSON.stringify(['path', projectId, worktreeId, absolutePath])
      : null;
  return useResolvedShareSourceState(key, active, () =>
    projectId === undefined || worktreeId === undefined || absolutePath === null
      ? Promise.resolve(null)
      : workspaceFileShareSource(projectId, worktreeId, absolutePath),
  );
}

export function useChangedFileShareSourceState(
  scope: { readonly projectId: string; readonly worktreeId: string } | null,
  file: ChangedFileLocation,
  active = true,
): ResolvedShareSourceState {
  const key =
    scope === null
      ? null
      : JSON.stringify([
          'changed',
          scope.projectId,
          scope.worktreeId,
          file.repoId ?? null,
          file.path,
        ]);
  return useResolvedShareSourceState(key, active, () =>
    scope === null
      ? Promise.resolve(null)
      : changedFileShareSource(scope.projectId, scope.worktreeId, file),
  );
}
