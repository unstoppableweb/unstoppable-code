import { useEffect, useState } from 'react';
import type {
  ActivityChangedFilesResponse,
  ChangedFileInfo,
  FileDiffSource,
} from '@canopy/desktop-shared/types';
import { useActivityStore } from '@/stores/activityStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { requestChangedFilesRefresh } from '@/stores/changedFilesRefreshRuntime';

const CHANGED_FILES_RETRY_INITIAL_MS = 1_000;
const CHANGED_FILES_RETRY_MAX_MS = 30_000;

export interface OpenFileDiffTarget {
  file: ChangedFileInfo;
  source: FileDiffSource;
}
function normalizePath(value: string): string {
  const normalized = isWindowsAbsolutePath(value)
    ? value.replace(/\\/g, '/')
    : value;
  return normalized.replace(/\/+$/, '');
}

function isWindowsAbsolutePath(value: string): boolean {
  return (
    /^[a-z]:[\\/]/i.test(value) ||
    value.startsWith('\\\\') ||
    value.startsWith('//')
  );
}

function pathsEqual(left: string, right: string): boolean {
  const normalizedLeft = normalizePath(left);
  const normalizedRight = normalizePath(right);
  if (
    isWindowsAbsolutePath(normalizedLeft) &&
    isWindowsAbsolutePath(normalizedRight)
  ) {
    return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase();
  }
  return normalizedLeft === normalizedRight;
}

export function getChangedFileSources(
  changedFiles: ActivityChangedFilesResponse,
  file: Pick<ChangedFileInfo, 'path' | 'repoId'>,
): Array<'uncommitted' | 'committed'> {
  return (['uncommitted', 'committed'] as const).filter((source) =>
    changedFiles[source].some(
      (candidate) =>
        (candidate.repoId ?? 'default') === (file.repoId ?? 'default') &&
        candidate.path === file.path,
    ),
  );
}

export function matchChangedFileForPath(
  changedFiles: ActivityChangedFilesResponse,
  roots: Map<string | undefined, string>,
  filePath: string,
): OpenFileDiffTarget | null {
  const findMatch = (files: ChangedFileInfo[]): ChangedFileInfo | undefined =>
    files.find((file) => {
      const root = roots.get(file.repoId);
      if (!root) {
        return false;
      }
      return pathsEqual(`${normalizePath(root)}/${file.path}`, filePath);
    });

  const uncommittedMatch = findMatch(changedFiles.uncommitted);
  if (uncommittedMatch) {
    return { file: uncommittedMatch, source: 'uncommitted' };
  }
  const committedMatch = findMatch(changedFiles.committed);
  return committedMatch ? { file: committedMatch, source: 'committed' } : null;
}

export function useOpenFileDiffTarget(
  projectId: string,
  worktreeId: string,
  filePath: string,
  enabled = true,
): OpenFileDiffTarget | null {
  const key = `${projectId}/${worktreeId}`;
  const changedFiles = useActivityStore((state) => state.changedFiles[key]);
  const diffStats = useProjectsStore((state) => state.diffStats[key]);
  const hasUncommittedChanges = useProjectsStore(
    (state) => state.uncommittedChanges[key],
  );
  const hasCommitsAhead = useProjectsStore((state) => state.commitsAhead[key]);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = CHANGED_FILES_RETRY_INITIAL_MS;

    const refresh = (): void => {
      void requestChangedFilesRefresh(projectId, worktreeId, {
        kind: 'automatic',
      })
        .then((files) => {
          if (cancelled) {
            return;
          }
          if (files === undefined) {
            retryTimer = setTimeout(refresh, retryDelay);
            retryDelay = Math.min(retryDelay * 2, CHANGED_FILES_RETRY_MAX_MS);
          }
        })
        .catch(() => {
          if (cancelled) {
            return;
          }
          retryTimer = setTimeout(refresh, retryDelay);
          retryDelay = Math.min(retryDelay * 2, CHANGED_FILES_RETRY_MAX_MS);
        });
    };

    refresh();
    return (): void => {
      cancelled = true;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
      }
    };
  }, [
    diffStats?.deletions,
    diffStats?.insertions,
    enabled,
    hasCommitsAhead,
    hasUncommittedChanges,
    key,
    projectId,
    worktreeId,
  ]);

  const [target, setTarget] = useState<OpenFileDiffTarget | null>(null);

  useEffect(() => {
    if (!changedFiles) {
      setTarget(null);
      return;
    }

    let cancelled = false;
    void (async (): Promise<void> => {
      const repoIds = new Set<string | undefined>();
      for (const file of [
        ...changedFiles.uncommitted,
        ...changedFiles.committed,
      ]) {
        repoIds.add(file.repoId);
      }

      const roots = new Map<string | undefined, string>();
      await Promise.all(
        Array.from(repoIds).map(async (repoId) => {
          try {
            const root = await window.api.getWorktreePath({
              projectId,
              worktreeId,
              ...(repoId ? { repoId } : {}),
            });
            roots.set(repoId, root);
          } catch {}
        }),
      );
      if (cancelled) {
        return;
      }

      setTarget(matchChangedFileForPath(changedFiles, roots, filePath));
    })();

    return (): void => {
      cancelled = true;
    };
  }, [changedFiles, filePath, projectId, worktreeId]);

  return target;
}
