import type { RedeemedExecutionSecrets } from '@canopy/core-runtime/node/execution-secrets';
import { mkdir } from 'node:fs/promises';
import { setBrandEnv } from '@canopy/execution-engine/brand/env';
import type {
  WorkerScriptContext,
  WorkerScriptExecuteParams,
} from '@canopy/protocol/canopy-core';
import {
  scriptContextUnavailableError,
  type ScriptExecutionPlace,
} from '@canopy/core-runtime/node/script/execution';
import { getEnhancedEnv } from '../pipelines/config-paths';
import { resolveMemberCheckoutPath } from './member-checkout-path';
import {
  getAppAdvisorHomeDir,
  getWorkspaceWorktreeRootRepoDir,
  getWorktreeDir,
} from './paths';
import { validateId } from './validation';
import { readWorkspaceConfig } from './workspace-persistence';
import { buildWorktreeDataEnv } from './worktree-data-env';

function validIds(...ids: string[]): boolean {
  try {
    ids.forEach((id) => validateId(id, 'id'));
    return true;
  } catch {
    return false;
  }
}

/**
 * The desktop's projection of a `worker.script.execute` scope and context
 * onto its trusted checkouts and environments (CAN-4143). Scripts run with
 * the worktree data environment.
 */
export async function resolveScriptExecutionPlace(
  scope: WorkerScriptExecuteParams['scope'],
  context: WorkerScriptContext,
  secrets: RedeemedExecutionSecrets,
): Promise<ScriptExecutionPlace> {
  if (context.kind === 'automation-home') {
    const cwd = getAppAdvisorHomeDir();
    await mkdir(cwd, { recursive: true });
    return {
      cwd,
      env: {
        ...getEnhancedEnv({
          environment: { runtime: 'canopy', values: 'public' },
          includeCanopySecrets: false,
        }),
        ...secrets.env,
      },
    };
  }
  const { workspaceId, worktreeId } = scope;
  if (
    workspaceId === undefined ||
    worktreeId === undefined ||
    !validIds(workspaceId, worktreeId)
  )
    throw scriptContextUnavailableError();
  switch (context.kind) {
    case 'project':
      return {
        cwd: getWorktreeDir(workspaceId, worktreeId),
        env: buildWorktreeDataEnv(workspaceId, worktreeId, undefined, {
          runtime: 'canopy',
          secretEnv: secrets.env,
        }),
      };
    case 'workspace-root':
      return {
        cwd: getWorkspaceWorktreeRootRepoDir(workspaceId, worktreeId),
        env: buildWorktreeDataEnv(workspaceId, worktreeId, undefined, {
          runtime: 'canopy',
          secretEnv: secrets.env,
        }),
      };
    case 'workspace-repo': {
      if (!validIds(context.repoId)) throw scriptContextUnavailableError();
      const childRepoEnv: NodeJS.ProcessEnv = {};
      setBrandEnv(childRepoEnv, 'WORKSPACE_CHILD_REPO_ID', context.repoId);
      return {
        // A member sharing a repository runs in its owner's checkout.
        cwd: await resolveMemberCheckoutPath(
          workspaceId,
          worktreeId,
          context.repoId,
          async () => (await readWorkspaceConfig(workspaceId)).repos,
        ),
        env: buildWorktreeDataEnv(workspaceId, worktreeId, childRepoEnv, {
          runtime: 'canopy',
          secretEnv: secrets.env,
        }),
      };
    }
    case 'shared-container':
      // Retired with whole-workspace sharing (CAN-10121).
      throw scriptContextUnavailableError();
  }
}
