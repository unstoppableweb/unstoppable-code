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

/**
 * Applies main-owned active chat busy status to a daemon-computed candidate
 * using legacy `resolveBusyReason` precedence:
 * `setup-pending` > `health-issue` > `active-chat` > `running-pipeline`.
 */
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

/**
 * Projects the path-free daemon wire response of
 * `core.workspace.existingWorktreeJoinOptions.list` onto the legacy desktop IPC
 * response shape by attaching single-repo `repoPath` locally and overlaying
 * main-owned active chat state (CAN-9912).
 */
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

/**
 * Desktop route entry point for `workspace:list-existing-worktree-join-options`
 * (CAN-9912). Overlays main-owned `getActiveChatIds` onto daemon-computed
 * candidates with legacy `resolveBusyReason` precedence for IPC and App Advisor.
 */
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
