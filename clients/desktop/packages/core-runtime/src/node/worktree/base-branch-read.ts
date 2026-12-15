import { join } from 'node:path';
import {
  CORE_WORKTREE_TRACKED_REPO_BRANCHES_MAX,
  type CoreWorktreeBaseBranchGetResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { readNodeW5File } from '../w5/file-store';
import {
  w5ManifestImagePath,
  w5WorktreesImagePath,
} from '../w5/record-image-repositories';
import { readWorktreeList } from '../workspace/read-formats';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Pure read-only tracked base branch reader (CAN-9912). Reads only
 * `workspaces/<workspaceId>/workspace.json` and `worktrees.json` under the
 * canonical data root; spawns no Git subprocess and writes nothing.
 */

function nonemptyBranchName(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    ? value
    : null;
}

function normalizeTrackedRepoBaseBranches(
  value: unknown,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (!isRecord(value)) return normalized;
  let count = 0;
  for (const [repoId, rawBranch] of Object.entries(value)) {
    if (count >= CORE_WORKTREE_TRACKED_REPO_BRANCHES_MAX) break;
    if (repoId.length === 0 || repoId.length > 512) continue;
    const branchName = nonemptyBranchName(rawBranch);
    if (branchName !== null) {
      normalized[repoId] = branchName;
      count += 1;
    }
  }
  return normalized;
}

async function readIsMultiRepo(
  workspacesRoot: string,
  workspaceId: string,
): Promise<boolean> {
  const manifestRead = await readNodeW5File(
    w5ManifestImagePath(workspacesRoot, workspaceId),
  );
  if (manifestRead.state === 'absent') return false;
  if (manifestRead.state !== 'present') {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The workspace manifest could not be read by the daemon.',
      retry: { kind: 'never' },
    });
  }
  try {
    // Desktop workspace.json manifests can be v1 or v2 (whereas
    // readWorkspaceManifest currently accepts only v1), so we check only that
    // the file parses as an object and inspect its `type` field.
    const parsed: unknown = JSON.parse(manifestRead.raw);
    if (!isRecord(parsed)) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'The workspace manifest is malformed.',
        retry: { kind: 'never' },
      });
    }
    return parsed.type === 'multi-repo';
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The workspace manifest could not be parsed by the daemon.',
      retry: { kind: 'never' },
    });
  }
}

export async function readWorktreeBaseBranchFromDataRoot(
  dataRoot: string,
  workspaceId: string,
  worktreeId: string,
  repoId?: string,
): Promise<CoreWorktreeBaseBranchGetResult> {
  const workspacesRoot = join(dataRoot, 'workspaces');
  const [isMultiRepo, worktreesRead] = await Promise.all([
    readIsMultiRepo(workspacesRoot, workspaceId),
    readNodeW5File(w5WorktreesImagePath(workspacesRoot, workspaceId)),
  ]);

  const parsed = readWorktreeList(worktreesRead, workspaceId);
  if (parsed.authority === 'unreadable') {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The worktree list could not be read by the daemon.',
      retry: { kind: 'never' },
    });
  }
  const row =
    parsed.authority === 'ok'
      ? parsed.worktrees.find((candidate) => candidate.uuid === worktreeId)
      : undefined;
  if (parsed.authority === 'ok' && row === undefined && !parsed.complete) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The worktree list is incomplete on the daemon.',
      retry: { kind: 'never' },
    });
  }

  const trackedBaseBranch = nonemptyBranchName(row?.trackedBaseBranch);
  const trackedRepoBaseBranches = normalizeTrackedRepoBaseBranches(
    row?.trackedRepoBaseBranches,
  );
  const resolvedTrackedBranch = !isMultiRepo
    ? trackedBaseBranch
    : repoId !== undefined
      ? (trackedRepoBaseBranches[repoId] ?? null)
      : null;

  return {
    isMultiRepo,
    trackedBaseBranch,
    trackedRepoBaseBranches,
    resolvedTrackedBranch,
  };
}
