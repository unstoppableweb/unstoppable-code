import { basename, dirname, join } from 'node:path';
import {
  bindPrStateHost,
  isPrStateHostBound,
} from '@canopy/core-runtime/node/github/pr-state/host';
import { createGitHubPrStateWriter } from '@canopy/core-runtime/node/github/pr-state-store';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  interpretPrMergeQueueHookSample,
  readPrMergeQueueSnapshot,
} from '@canopy/protocol/github-pr-state/merge-queue';
import type { UsageMetricEvent } from '@canopy/protocol/observability';

export interface DaemonPrStateRoot {
  readonly dataRoot: string;
  recordUsage(event: UsageMetricEvent): void;
  warn(message: string, ...rest: unknown[]): void;
}

let bound = false;
let active: DaemonPrStateRoot | null = null;

function root(): DaemonPrStateRoot {
  if (!active) throw new Error('The pull request state folder is not open.');
  return active;
}

function segment(value: string): string {
  if (!value || value === '.' || value === '..' || /[\\/:\0]/.test(value))
    throw new Error('A pull request state path must use safe folder names.');
  return value;
}

function worktreeDataDir(workspaceId: string, worktreeId: string): string {
  return join(
    root().dataRoot,
    'workspaces',
    segment(workspaceId),
    'worktree-data',
    segment(worktreeStorageKey(workspaceId, segment(worktreeId))),
  );
}

function stateDir(
  workspaceId: string,
  worktreeId: string,
  repoStorageKey: string,
): string {
  return join(
    worktreeDataDir(workspaceId, worktreeId),
    'github-pr',
    segment(repoStorageKey),
  );
}

function isStateDir(directory: string): boolean {
  const prDir = dirname(directory);
  const worktreeDir = dirname(prDir);
  const dataDir = dirname(worktreeDir);
  const workspaceDir = dirname(dataDir);
  return (
    basename(prDir) === 'github-pr' &&
    basename(dataDir) === 'worktree-data' &&
    dirname(workspaceDir) === join(root().dataRoot, 'workspaces')
  );
}

export function openDaemonPrState(
  next: DaemonPrStateRoot,
  platform: string | null,
): () => void {
  if (!bound) {
    if (isPrStateHostBound())
      throw new Error('Another host already keeps the pull request state.');
    const writer = createGitHubPrStateWriter({ platform, isStateDir });
    bindPrStateHost({
      platform,
      mkdir: (path, options) => writer.mkdir(path, options),
      writeFile: (path, data, encoding) =>
        writer.writeFile(path, data, encoding),
      rename: (from, to) => writer.rename(from, to),
      rm: (path, options) => writer.rm(path, options),
      promote: (set) => writer.promote(set),
      getGitHubPrStateDir: stateDir,
      getWorktreeDataDir: worktreeDataDir,
      getExecutionObservabilityIngest: (): {
        recordUsageMetricEvent(event: UsageMetricEvent): void;
      } => ({
        recordUsageMetricEvent: (event) => root().recordUsage(event),
      }),
      logMainProcessWarn: (message, ...rest) => root().warn(message, ...rest),
      interpretPrMergeQueueHookSample,
      readPrMergeQueueSnapshot,
    });
    bound = true;
  }
  active = next;
  return () => {
    if (active === next) active = null;
  };
}
