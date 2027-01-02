import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_WORKTREE_EFFECTIVE_BINDING_PENDING,
  type CoreWorktreeEffectiveGetParams,
  type CoreWorktreeEffectiveGetResult,
} from '@canopy/protocol/canopy-core';
import type { WorktreeEffectiveOverrides } from '@canopy/desktop-shared/types';
import { resolveWorktreeEffectiveFor } from '../lib/sidebar-items';
import { organizationProjectsAvailable } from '../local-only/hosted-features';
import {
  daemonWorktreeReadUnavailable,
  errorPayload,
  onDaemonSharedFailClosed,
} from './electron-daemon-worktree-access';

export async function readWorktreeEffectiveInDaemon(
  params: CoreWorktreeEffectiveGetParams,
): Promise<CoreWorktreeEffectiveGetResult> {
  const answer = await onDaemonSharedFailClosed(
    'core.worktree.effective.get',
    (session) => session.query('core.worktree.effective.get', params),
  );
  if (answer === null) throw daemonWorktreeReadUnavailable();
  return answer;
}

export async function askBindingOnce<
  Params extends { bindOrganizationHooks: boolean },
  Result,
>(
  params: Params,
  query: (params: Params) => Promise<Result>,
  bind: () => Promise<unknown>,
): Promise<Result> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await query(params);
    } catch (error) {
      if (errorPayload(error)?.code !== CORE_WORKTREE_EFFECTIVE_BINDING_PENDING)
        throw error;
      if (attempt > 0)
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            message:
              "This project's organization hooks couldn't be bound. Try again in a moment.",
            retry: { kind: 'same_request' },
          },
          error,
        );
      await bind();
      params.bindOrganizationHooks = false;
    }
  }
}

export async function resolveWorktreeEffectiveOnDaemon(
  workspaceId: string,
  worktreeIds: readonly string[] | undefined,
  query = readWorktreeEffectiveInDaemon,
): Promise<Record<string, WorktreeEffectiveOverrides>> {
  const params: CoreWorktreeEffectiveGetParams = {
    workspaceId,
    ...(worktreeIds ? { worktreeIds: [...worktreeIds] } : {}),
    bindOrganizationHooks: organizationProjectsAvailable(),
  };
  const { worktrees } = await askBindingOnce(params, query, () =>
    resolveWorktreeEffectiveFor(workspaceId, 'worktree.effective', worktreeIds),
  );
  return worktrees as Record<string, WorktreeEffectiveOverrides>;
}
