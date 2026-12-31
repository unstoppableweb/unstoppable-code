import { getActiveChatIds } from '@canopy/core-runtime/node/agent/session';
import type {
  ExistingWorktreeJoinCandidate,
  ExistingWorktreeJoinOptionsRequest,
  ExistingWorktreeJoinOptionsResponse,
  ExistingWorktreeJoinWorkspaceGroup,
} from '@canopy/desktop-shared/types';
import type { CoreWorkspaceExistingWorktreeJoinOptionsListResult } from '@canopy/protocol/canopy-core';
import { queryDaemonExistingWorktreeJoinOptions } from '../canopy-runtime/electron-daemon-existing-worktree-join-access';
import { validateId } from './validation';
import { readWorkspaceConfigDetailed } from './workspace-persistence';

function overlayMainActiveChatBusyReason(
  candidate: ExistingWorktreeJoinCandidate,
  getActiveChatIdsForWorktree: (
    workspaceId: string,
    worktreeId: string,
  ) => readonly string[],
): ExistingWorktreeJoinCandidate {
  if (
    candidate.busyReason === 'setup-pending' ||
    candidate.busyReason === 'health-issue'
  ) {
    return candidate;
  }
  if (
    getActiveChatIdsForWorktree(candidate.workspaceId, candidate.worktreeId)
      .length > 0
  ) {
    return {
      ...candidate,
      busyReason: 'active-chat',
      repoOverlaps: [],
      addsNewRepo: false,
    };
  }
  return candidate;
}

export async function projectDaemonExistingWorktreeJoinOptionsToLegacy(
  wire: CoreWorkspaceExistingWorktreeJoinOptionsListResult,
  lookupSingleRepoPath: (workspaceId: string) => Promise<string | undefined>,
  getActiveChatIdsForWorktree: (
    workspaceId: string,
    worktreeId: string,
  ) => readonly string[] = () => [],
): Promise<ExistingWorktreeJoinOptionsResponse> {
  const groups: ExistingWorktreeJoinWorkspaceGroup[] = await Promise.all(
    wire.groups.map(
      async (group): Promise<ExistingWorktreeJoinWorkspaceGroup> => {
        const candidates = group.candidates.map((candidate) =>
          overlayMainActiveChatBusyReason(
            candidate,
            getActiveChatIdsForWorktree,
          ),
        );
        if (group.isMultiRepo) {
          return {
            workspaceId: group.workspaceId,
            workspaceName: group.workspaceName,
            color: group.color,
            isMultiRepo: true,
            repoCount: group.repoCount,
            temporary: group.temporary,
            candidates,
          };
        }
        const repoPath = await lookupSingleRepoPath(group.workspaceId);
        return {
          workspaceId: group.workspaceId,
          workspaceName: group.workspaceName,
          color: group.color,
          isMultiRepo: false,
          repoCount: group.repoCount,
          temporary: false,
          ...(repoPath !== undefined ? { repoPath } : {}),
          candidates,
        };
      },
    ),
  );
  return { groups };
}

async function readLocalSingleRepoPath(
  workspaceId: string,
): Promise<string | undefined> {
  const detail = await readWorkspaceConfigDetailed(workspaceId);
  if (detail.authority !== 'ok' || detail.config.type !== 'single-repo') {
    return undefined;
  }
  return detail.config.repoPath;
}

export interface DaemonExistingWorktreeJoinRouteDeps {
  readonly queryJoinOptions?: (params: {
    readonly sourceWorkspaceId: string;
    readonly sourceWorktreeId: string;
  }) => Promise<CoreWorkspaceExistingWorktreeJoinOptionsListResult>;
  readonly lookupSingleRepoPath?: (
    workspaceId: string,
  ) => Promise<string | undefined>;
  readonly getActiveChatIds?: (
    workspaceId: string,
    worktreeId: string,
  ) => readonly string[];
}

export async function listDaemonExistingWorktreeJoinOptions(
  request: ExistingWorktreeJoinOptionsRequest,
  deps?: DaemonExistingWorktreeJoinRouteDeps,
): Promise<ExistingWorktreeJoinOptionsResponse> {
  validateId(request.sourceWorkspaceId, 'sourceWorkspaceId');
  validateId(request.sourceWorktreeId, 'sourceWorktreeId');
  const params = {
    sourceWorkspaceId: request.sourceWorkspaceId,
    sourceWorktreeId: request.sourceWorktreeId,
  };
  const wire = deps?.queryJoinOptions
    ? await deps.queryJoinOptions(params)
    : await queryDaemonExistingWorktreeJoinOptions(params);
  return projectDaemonExistingWorktreeJoinOptionsToLegacy(
    wire,
    deps?.lookupSingleRepoPath ?? readLocalSingleRepoPath,
    deps?.getActiveChatIds ?? getActiveChatIds,
  );
}
