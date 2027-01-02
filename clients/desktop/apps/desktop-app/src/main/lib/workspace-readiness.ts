import { access } from 'node:fs/promises';
import type {
  CoreWorkspaceReadinessGetParams,
  CoreWorkspaceReadinessGetResult,
  CoreWorkspaceReadinessIssue,
} from '@canopy/protocol/canopy-core';
import type {
  ReadWorkspaceReadinessResponse,
  WorkspaceReadinessIssue,
} from '@canopy/desktop-shared/types';
import {
  daemonWorktreeReadUnavailable,
  onDaemonSharedFailClosed,
} from '../canopy-runtime/electron-daemon-worktree-access';
import { askBindingOnce } from '../canopy-runtime/daemon-worktree-effective-route';
import { getEnhancedEnv } from '../pipelines/config-paths';
import { enqueueWorkspaceLocalMemoryImportBatch } from '../memory/local/import/import-job';
import { organizationProjectsAvailable } from '../local-only/hosted-features';
import {
  resolveProjectHooks,
  resolveWorkspaceRepoHooks,
  resolveWorkspaceRootHooks,
} from './hook-resolver';
import {
  memberCheckoutRowReader,
  resolveMemberCheckoutPath,
} from './member-checkout-path';
import { getWorkspaceWorktreeRootRepoDir, getWorktreeDir } from './paths';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { readWorkspaceConfig } from './workspace-persistence';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const issueShapesMatch: Same<
  CoreWorkspaceReadinessIssue,
  WorkspaceReadinessIssue
> = true;
void issueShapesMatch;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw cause;
  }
}

async function bindReadinessHooks(
  workspaceId: string,
  worktreeId: string | undefined,
): Promise<void> {
  const config = await readWorkspaceConfig(workspaceId);
  const at = async (
    baseline: string,
    checkout?: string,
  ): Promise<string | undefined> =>
    checkout === undefined
      ? resolveProjectReferenceRepoPath(baseline)
      : (await exists(checkout))
        ? checkout
        : undefined;
  if (config.type === 'single-repo') {
    const repoPath =
      config.repoPath &&
      (await at(
        config.repoPath,
        worktreeId && getWorktreeDir(workspaceId, worktreeId),
      ));
    if (config.repoPath && repoPath)
      await resolveProjectHooks(
        { ...config, id: workspaceId, repoPath: config.repoPath },
        repoPath,
      );
    return;
  }
  const workspaceRootPath = worktreeId
    ? getWorkspaceWorktreeRootRepoDir(workspaceId, worktreeId)
    : config.sourceRepoPath &&
      (await resolveWorkspaceReferenceRepoPath(config.sourceRepoPath));
  const paths = {
    localConfig: config,
    workspaceRootPath: workspaceRootPath || undefined,
  };
  const readRow =
    worktreeId && memberCheckoutRowReader(workspaceId, worktreeId);
  await Promise.all([
    config.sourceRepoPath &&
      paths.workspaceRootPath &&
      resolveWorkspaceRootHooks(workspaceId, paths),
    ...config.repos.map(async (repo) => {
      const repoPath = await at(
        repo.repoPath,
        worktreeId &&
          readRow &&
          (await resolveMemberCheckoutPath(
            workspaceId,
            worktreeId,
            repo.id,
            () => Promise.resolve(config.repos),
            readRow,
          )),
      );
      if (repoPath)
        await resolveWorkspaceRepoHooks(workspaceId, repo.id, {
          ...paths,
          repoPath,
        });
    }),
  ]);
}

export async function readReadinessInDaemon(
  params: CoreWorkspaceReadinessGetParams,
): Promise<CoreWorkspaceReadinessGetResult> {
  const answer = await onDaemonSharedFailClosed(
    'core.workspace.readiness.get',
    (session) => session.query('core.workspace.readiness.get', params),
  );
  if (answer === null) throw daemonWorktreeReadUnavailable();
  return answer;
}

export async function computeWorkspaceReadinessAudit(
  workspaceId: string,
  worktreeId?: string,
  query = readReadinessInDaemon,
): Promise<ReadWorkspaceReadinessResponse> {
  const env = getEnhancedEnv({
    environment: { runtime: 'agent', workspaceId },
  });
  const params: CoreWorkspaceReadinessGetParams = {
    workspaceId,
    ...(worktreeId === undefined ? {} : { worktreeId }),
    claudeCompatRequired: ['BEDROCK', 'VERTEX', 'FOUNDRY'].some((backend) => {
      const value = (env[`CLAUDE_CODE_USE_${backend}`] ?? '')
        .trim()
        .toLowerCase();
      return value !== '' && !['0', 'false', 'off', 'no'].includes(value);
    }),
    bindOrganizationHooks: organizationProjectsAvailable(),
  };
  const answer = await askBindingOnce(params, query, () =>
    bindReadinessHooks(workspaceId, worktreeId),
  );
  void enqueueWorkspaceLocalMemoryImportBatch(workspaceId).catch(
    () => undefined,
  );
  return answer;
}
