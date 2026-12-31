import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  acquireW5DesktopDeleteGate,
  W5DesktopDeleteAdmissionError,
  type W5DesktopDeleteGate,
} from '@canopy/core-platform/w5-process-file-lock';
import { resolveContainedRealPath } from '@canopy/core-runtime/node/path-safety';
import { inspectDestructiveJournals } from '@canopy/core-runtime/node/w5/destructive-journal';
import type { WorkspaceLifecycleSerializer } from '@canopy/core-runtime/node/w5/workspace-lifecycle-serializer';
import { LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN } from '@canopy/protocol/remote-control/shell/lifecycle-journal';

export interface DeferredCleanupExclusion {
  readonly dataRoot: string;
  readonly lifecycle: Pick<WorkspaceLifecycleSerializer, 'run'>;
}

export async function withAppExcluded<T>(
  { dataRoot, lifecycle }: DeferredCleanupExclusion,
  projectId: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T | 'app-running'> {
  return lifecycle.run<T | 'app-running'>(
    projectId,
    'worktreeDelete',
    async () => {
      let gate: W5DesktopDeleteGate;
      try {
        gate = await acquireW5DesktopDeleteGate(dataRoot, 'delete');
      } catch (error) {
        if (error instanceof W5DesktopDeleteAdmissionError)
          return 'app-running';
        throw error;
      }
      try {
        return await work();
      } finally {
        gate.close();
      }
    },
    signal,
  );
}

export async function hasUnfinishedRemoval(
  dataRoot: string,
  projectId: string,
): Promise<boolean> {
  const { records, issues } = await inspectDestructiveJournals(dataRoot);
  return (
    issues.some(
      ({ path }) =>
        path === 'w5/destructive-lifecycles' ||
        LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(basename(path)),
    ) ||
    records.some(
      ({ record }) =>
        record.workspaceId === projectId && record.state !== 'completed',
    )
  );
}

export async function containedFilePresent(
  dataRoot: string,
  ...segments: readonly string[]
): Promise<boolean> {
  const path = join(dataRoot, ...segments);
  try {
    await resolveContainedRealPath(dataRoot, path);
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}
