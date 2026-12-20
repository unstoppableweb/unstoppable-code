import type {
  AdhocMultiRepoJoinOption,
  AdhocMultiRepoJoinOptionsRequest,
  AdhocMultiRepoJoinOptionsResponse,
} from '@canopy/desktop-shared/types';
import type { CoreWorkspaceAdhocJoinOptionsListResult } from '@canopy/protocol/canopy-core';
import { queryDaemonAdhocMultiRepoJoinOptions } from '../canopy-runtime/electron-daemon-adhoc-join-access';
import { validateId } from './validation';
import { readWorkspaceConfigDetailed } from './workspace-persistence';

/**
 * Projects the path-free daemon wire response of
 * `core.workspace.adhocMultiRepoJoinOptions.list` onto the legacy desktop IPC
 * response shape by attaching single-repo `repoPath` locally (CAN-9912).
 */
export async function projectDaemonAdhocJoinOptionsToLegacy(
  wire: CoreWorkspaceAdhocJoinOptionsListResult,
  lookupSingleRepoPath: (workspaceId: string) => Promise<string | undefined>,
): Promise<AdhocMultiRepoJoinOptionsResponse> {
  const options: AdhocMultiRepoJoinOption[] = await Promise.all(
    wire.options.map(async (option): Promise<AdhocMultiRepoJoinOption> => {
      if (option.isMultiRepo) {
        return {
          id: option.id,
          name: option.name,
          color: option.color ?? '',
          isMultiRepo: true,
          repoCount: option.repoCount,
          temporary: option.temporary,
        };
      }
      const repoPath = await lookupSingleRepoPath(option.id);
      return {
        id: option.id,
        name: option.name,
        color: option.color ?? '',
        isMultiRepo: false,
        repoCount: option.repoCount,
        temporary: false,
        repoPath,
      };
    }),
  );
  return { options };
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

/**
 * Desktop route entry point for `workspace:list-adhoc-multi-repo-join-options`
 * (CAN-9912). Ready to be called from `listAdhocMultiRepoJoinOptions` once
 * #14443 clears `apps/desktop-app/src/main/lib/adhoc-multi-repo-workspaces.ts`.
 */
export async function listDaemonAdhocMultiRepoJoinOptions(
  request: AdhocMultiRepoJoinOptionsRequest,
): Promise<AdhocMultiRepoJoinOptionsResponse> {
  validateId(request.sourceWorkspaceId, 'sourceWorkspaceId');
  const wire = await queryDaemonAdhocMultiRepoJoinOptions(
    request.sourceWorkspaceId,
  );
  return projectDaemonAdhocJoinOptionsToLegacy(wire, readLocalSingleRepoPath);
}
