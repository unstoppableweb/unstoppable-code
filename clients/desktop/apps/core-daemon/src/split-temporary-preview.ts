import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git';
import {
  createCoreWorkspaceSplitTemporaryPreviewModule,
  createSplitPreviewChatStoreReaders,
  type SplitPreviewExecutionRecord,
  type SplitPreviewPlanRecord,
} from '@canopy/core-runtime/node/workspace/split-temporary-preview';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { listExecutionSummaries } from './pipeline-execution-reads';

export const CORE_WORKSPACE_SPLIT_TEMPORARY_APPROVAL_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_WORKSPACE_SPLIT_TEMPORARY_GRANTS.approveDestructive];

export interface DaemonSplitTemporaryPreviewModuleOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly gitProbeTimeoutMs: number;
  readonly flushChatScope?: (
    workspaceId: string,
    worktreeId: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly now?: () => number;
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readOptionalJson(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function isPlanRecord(value: unknown): value is SplitPreviewPlanRecord {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    Array.isArray(value.linkedExecutionIds)
  );
}

/**
 * Composes `core.workspace.splitTemporary.preview` on `core-daemon` (CAN-9912).
 *
 * Strictly read-only: reads W5 workspace records, canonical V2/V1 chat tabs,
 * archives, and transcript attachments (via `core-runtime`), tracked plans,
 * full `ExecutionSummary` records (via `listExecutionSummaries`, matched on
 * `worktreeId` only), attachment filenames, and Git common directories via the
 * daemon's trusted `GitRepositoryReader`.
 */
export function createDaemonSplitTemporaryPreviewModule(
  options: DaemonSplitTemporaryPreviewModuleOptions,
): RuntimeModule {
  const workspacesRoot = join(options.dataRoot, 'workspaces');
  const executionsDir = join(options.dataRoot, 'pipeline-executions');
  const chatStoreReaders = createSplitPreviewChatStoreReaders(workspacesRoot);

  return createCoreWorkspaceSplitTemporaryPreviewModule({
    dataRoot: options.dataRoot,
    pathFlavor: options.os === 'win32' ? 'win32' : 'posix',
    normalizer: options.normalizer,
    ...(options.flushChatScope
      ? { flushChatScope: options.flushChatScope }
      : {}),
    ...(options.now ? { now: options.now } : {}),
    ...chatStoreReaders,
    readTrackedPlans: async (workspaceId, storageKey) => {
      const parsed = await readOptionalJson(
        join(workspacesRoot, workspaceId, 'plans', `${storageKey}.json`),
      );
      if (!isRecord(parsed) || !Array.isArray(parsed.plans)) return [];
      return parsed.plans.filter(isPlanRecord);
    },
    listWorktreeExecutions: async (
      workspaceId,
      worktreeId,
      signal,
    ): Promise<readonly SplitPreviewExecutionRecord[]> => {
      const summaries = await listExecutionSummaries(executionsDir, { signal });
      return summaries.filter(
        (summary) =>
          summary.project_id === workspaceId &&
          summary.worktree_id === worktreeId,
      );
    },
    listWorktreeAttachmentNames: async (workspaceId, storageKey) => {
      const dir = join(workspacesRoot, workspaceId, 'attachments', storageKey);
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        return entries
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name);
      } catch (error) {
        if (isMissingFileError(error)) return [];
        throw error;
      }
    },
    readGitCommonDir: async (repoPath, signal) => {
      const timeout = AbortSignal.timeout(options.gitProbeTimeoutMs);
      const effectiveSignal = signal
        ? AbortSignal.any([timeout, signal])
        : timeout;
      try {
        const raw = (
          await options.git.read({ kind: 'common-dir' }, repoPath, {
            signal: effectiveSignal,
            environment: undefined,
          })
        ).trim();
        if (!raw) return null;
        return resolve(repoPath, raw);
      } catch {
        return null;
      }
    },
  });
}
