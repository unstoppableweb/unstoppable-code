import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CoreSummarySchedule,
  SummaryScope,
} from '@canopy/core-runtime/node/summary';
import { projectCoreSummaryGetResult } from '@canopy/core-runtime/node/worktree/summary-read';
import type {
  CanopyWorkspaceScope,
  CoreSummaryGetResult,
} from '@canopy/protocol/canopy-core';
import type {
  WorktreeSummaryData,
  WorktreeSummaryFile,
} from '@canopy/desktop-shared/types';
import { validateId } from '../lib/validation';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

export interface CoreSummaryAdapterHost {
  readSummaryFile(
    workspaceId: string,
    worktreeId: string,
  ): Promise<WorktreeSummaryFile | null>;
}

export interface CoreSummaryAdapterOptions {
  schedule: () => Pick<CoreSummarySchedule, 'isPending'>;
  captureLegacy?(summary: WorktreeSummaryData | null): void;
}

export const DESKTOP_SUMMARY_ADAPTER_HOST: CoreSummaryAdapterHost = {
  readSummaryFile: async (workspaceId, worktreeId) =>
    (
      await import('../lib/worktree-summary-persistence')
    ).readWorktreeSummaryFile(workspaceId, worktreeId),
};

export function projectWorktreeSummary(
  scope: SummaryScope,
  file: WorktreeSummaryFile | null,
  pending: boolean,
): CoreSummaryGetResult {
  return projectCoreSummaryGetResult(scope, file, pending, {
    oversizeErrorKind: 'internal',
  });
}

function summaryScope(scope: CanopyWorkspaceScope): SummaryScope {
  const { workspaceId, worktreeId } = scope;
  try {
    if (workspaceId === undefined || worktreeId === undefined)
      throw new Error('missing');
    validateId(workspaceId, 'workspaceId');
    validateId(worktreeId, 'worktreeId');
  } catch {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'A summary scope needs a workspace and worktree id.',
      retry: { kind: 'never' },
    });
  }
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined &&
      scope.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID)
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected summary authority or target is unavailable.',
      retry: { kind: 'never' },
    });
  return { workspaceId, worktreeId };
}

export function createCoreSummaryAdapter(
  host: CoreSummaryAdapterHost,
  options: CoreSummaryAdapterOptions,
): DesktopDomainAdapter {
  const { schedule: summarySchedule } = options;
  return {
    queries: {
      'core.summary.get': async (params): Promise<CoreSummaryGetResult> => {
        const scope = summaryScope(params.scope);
        const file = await host
          .readSummaryFile(scope.workspaceId, scope.worktreeId)
          .catch(() => null);
        options.captureLegacy?.(file?.summary ?? null);
        return projectWorktreeSummary(
          scope,
          file,
          summarySchedule().isPending(scope),
        );
      },
    },
  };
}
