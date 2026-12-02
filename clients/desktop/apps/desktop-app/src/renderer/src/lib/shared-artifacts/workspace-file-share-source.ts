import { useEffect, useRef, useState } from 'react';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { canShareFileAsArtifact } from '@canopy/ui-app/shared-artifacts';
import { innermostRootOf } from '@/lib/files/path-inside-root';
import { workspaceFileSourceFor } from '@/lib/files/workspace-file-source';

/**
 * The share source for a file on this computer that a surface knows only by
 * its absolute path (CAN-8230): the in-app browser's `file:` page and a chat
 * card's file. It is the locator the file viewer shares the same file under
 * (the innermost file root that holds it, and the path inside that root), so
 * every surface reads the same source index entry and shows the same state.
 *
 * A changed-file card knows its file by repository and path instead; it is
 * placed under its repository's root and named the same way (CAN-8241).
 * Resolved sources are remembered, so a card or button that mounts again
 * knows its source, and shows its last share state, at once.
 */

/** How long one worktree's file roots are reused. */
const ROOTS_FRESH_MS = 30_000;

interface RootsEntry {
  readonly at: number;
  readonly roots: Promise<readonly { repoId: string; absolutePath: string }[]>;
}

const rootsByWorktree = new Map<string, RootsEntry>();

/** The most resolved sources remembered; the oldest go first. */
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
      // A failed read isn't kept: the next ask tries again.
      if (rootsByWorktree.get(key)?.roots === roots)
        rootsByWorktree.delete(key);
      throw error;
    });
  rootsByWorktree.set(key, { at: Date.now(), roots });
  return roots;
}

/**
 * Whether a file could have a source, answered at once: a shareable type
 * (HTML, Markdown, an image or a PDF) in a worktree on this computer that
 * isn't someone else's shared folder. Only the file roots are left to read,
 * so a chat card reserves its share state's space for these files alone
 * (CAN-8327).
 */
export function mayShareWorkspaceFile(
  projectId: string,
  worktreeId: string,
  path: string,
): boolean {
  return (
    projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID &&
    workspaceFileSourceFor(worktreeId).onThisComputer &&
    canShareFileAsArtifact(path)
  );
}

/**
 * The source for `absolutePath`, or null when it isn't a shareable file
 * (HTML, Markdown, an image or a PDF) inside this worktree's file roots on
 * this computer. Another person's shared folder is never this person's to
 * publish.
 */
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

/** A changed file as a turn's diff names it. */
export interface ChangedFileLocation {
  /** Its repository's file root; absent in a single-repository project. */
  readonly repoId?: string;
  /** The path inside that repository. */
  readonly path: string;
}

/**
 * The source for a file the agent changed in the repository (CAN-8241), or
 * null. It is placed under its repository's root (in a single-repository
 * project, the root named after the project) and then named like any other
 * file on this computer, so the card shows what the file viewer shows.
 */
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
  // `pathInsideRoot` reads `/` as a separator on Windows roots too.
  const absolutePath = `${root.absolutePath.replace(/[\\/]+$/u, '')}/${file.path}`;
  return workspaceFileShareSource(projectId, worktreeId, absolutePath);
}

/** A resolved source, and whether it has settled (resolved or failed). */
interface ResolvedShareSourceState {
  readonly source: SharedArtifactSource | null;
  readonly settled: boolean;
}

/**
 * A resolved source as state. While `active` is false nothing is resolved,
 * but a source resolved before is still returned, so a remounted surface
 * shows its state before it is near the viewport again.
 */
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
        // A failed read isn't remembered: the next mount tries again.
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

/**
 * {@link workspaceFileShareSource} as state; null until it resolves. Resolves
 * only while `active` (a chat card near the viewport).
 */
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

/**
 * {@link useWorkspaceFileShareSource}, with whether the source has settled,
 * so a one-file card can tell "no source" from "not resolved yet" and keep
 * its Share button's space only for the latter (CAN-8327). A disabled
 * lookup is settled with no source.
 */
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

/**
 * {@link changedFileShareSource} as state, with whether it has settled; no
 * source until it resolves. Resolves only while `active` (a header near the
 * viewport).
 */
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
