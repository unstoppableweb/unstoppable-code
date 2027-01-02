import { isDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import type { OrgProjectMoveErrorCode } from '@canopy/protocol/org-projects';
import type {
  CreateOrgMemberCodeProjectRequest,
  CreateOrgMemberCodeProjectResult,
  CreateOrgMemberMultiRepoProjectRequest,
  CreateOrgMemberMultiRepoProjectResult,
  OrgMemberFolderRefusalReason,
  OrgProjectConversionErrorCode,
  OrgProjectConversionResult,
  OrgProjectConvertCoworkWorkspaceRequest,
  OrgProjectMoveRequest,
  OrgProjectMoveResult,
  SidebarItem,
} from '@canopy/desktop-shared/types';

interface MoveOptions {
  assertCanStart?: () => void;
}

export interface OrgProjectMoverDeps {
  readItems(): Promise<SidebarItem[]>;
  eligible(organizationId: string, kind: 'code' | 'cowork'): Promise<boolean>;
  code: {
    create(
      request: CreateOrgMemberCodeProjectRequest,
      options: MoveOptions & { scope: 'membership' },
    ): Promise<CreateOrgMemberCodeProjectResult>;
  };
  multiRepo: {
    create(
      request: CreateOrgMemberMultiRepoProjectRequest,
      options: MoveOptions & { scope: 'membership' },
    ): Promise<CreateOrgMemberMultiRepoProjectResult>;
  };
  materialization: {
    convertCoworkWorkspace(
      request: OrgProjectConvertCoworkWorkspaceRequest,
      options?: MoveOptions,
    ): Promise<OrgProjectConversionResult>;
  };
}

export interface OrgProjectMover {
  move(
    request: OrgProjectMoveRequest,
    assertCanMove?: () => void,
  ): Promise<OrgProjectMoveResult>;
}

type MoveFailure = Extract<OrgProjectMoveResult, { ok: false }>;

function failure(
  code: OrgProjectMoveErrorCode,
  organizationProjectId?: string,
): MoveFailure {
  return organizationProjectId === undefined
    ? { ok: false, code }
    : { ok: false, code, organizationProjectId };
}

export function moveCodeForConversion(
  code: OrgProjectConversionErrorCode,
): OrgProjectMoveErrorCode {
  switch (code) {
    case 'disabled':
      return 'unavailable';
    case 'member-project-limit':
      return 'limit-reached';
    case 'repository-mismatch':
      return 'repository-outside-organization';
    case 'unsupported-workspace':
    case 'workspace-not-found':
    case 'workspace-unreadable':
    case 'not-personal':
    case 'project-unavailable':
    case 'project-already-bound':
    case 'repository-unavailable':
    case 'busy':
    case 'offline':
      return code;
    case 'conversion-failed':
    case 'previously-converted':
      return 'move-failed';
    default:
      return 'move-failed';
  }
}

function moveCodeForRefusal(
  reason: OrgMemberFolderRefusalReason,
): OrgProjectMoveErrorCode {
  if (
    reason === 'outside-organization' ||
    reason === 'no-access' ||
    reason === 'ambiguous'
  )
    return 'repository-outside-organization';
  return reason === 'unreadable' ? 'move-failed' : 'unsupported-workspace';
}

function createFailure(
  result: Extract<
    CreateOrgMemberCodeProjectResult | CreateOrgMemberMultiRepoProjectResult,
    { ok: false }
  >,
): MoveFailure {
  const organizationProjectId =
    'organizationProjectId' in result
      ? result.organizationProjectId
      : undefined;
  switch (result.code) {
    case 'unavailable':
      return failure('unavailable', organizationProjectId);
    case 'limit-reached':
      return failure('limit-reached', organizationProjectId);
    case 'refused':
      return failure(moveCodeForRefusal(result.reason));
    case 'setup-failed':
      return failure(
        result.conversionCode === undefined
          ? 'move-failed'
          : moveCodeForConversion(result.conversionCode),
        organizationProjectId,
      );
    case 'create-failed':
      return failure('move-failed', organizationProjectId);
    default:
      return failure('move-failed', organizationProjectId);
  }
}

export function createOrgProjectMover(
  deps: OrgProjectMoverDeps,
): OrgProjectMover {
  const moving = new Set<string>();
  return {
    async move(request, assertCanMove): Promise<OrgProjectMoveResult> {
      const { workspaceId, organizationId } = request;
      if (moving.has(workspaceId)) return failure('busy');
      moving.add(workspaceId);
      const refused: { error?: Error } = {};
      const guard: MoveOptions = assertCanMove
        ? {
            assertCanStart: (): void => {
              try {
                assertCanMove();
              } catch (error) {
                if (error instanceof Error) refused.error = error;
                throw error;
              }
            },
          }
        : {};
      const answer = (result: OrgProjectMoveResult): OrgProjectMoveResult => {
        if (refused.error) throw refused.error;
        return result;
      };
      try {
        const item = (await deps.readItems()).find(
          (candidate) => candidate.id === workspaceId,
        );
        if (!item) return failure('workspace-not-found');
        if (item.owner !== undefined) return failure('not-personal');
        if (isDefaultCoworkWorkspaceId(item.id))
          return failure('unsupported-workspace');
        if (
          item.type !== 'single-repo' &&
          item.type !== 'multi-repo' &&
          item.type !== 'cowork'
        )
          return failure('unsupported-workspace');
        if (
          !(await deps.eligible(
            organizationId,
            item.type === 'cowork' ? 'cowork' : 'code',
          ))
        )
          return failure('unavailable');
        if (item.type === 'cowork') {
          const converted = await deps.materialization.convertCoworkWorkspace(
            { workspaceId: item.id, organizationId },
            guard,
          );
          return answer(
            converted.ok
              ? {
                  ok: true,
                  workspaceId: converted.workspaceId,
                  organizationId,
                  projectId: converted.owner.projectId,
                }
              : failure(
                  moveCodeForConversion(converted.code),
                  converted.organizationProjectId,
                ),
          );
        }
        const created =
          item.type === 'single-repo'
            ? await deps.code.create(
                {
                  organizationId,
                  name: item.name,
                  folderPath: item.repoPath,
                },
                { scope: 'membership', ...guard },
              )
            : await deps.multiRepo.create(
                { organizationId, name: item.name, localWorkspaceId: item.id },
                { scope: 'membership', ...guard },
              );
        return answer(
          created.ok
            ? {
                ok: true,
                workspaceId: created.localWorkspaceId,
                organizationId,
                projectId: created.organizationProjectId,
              }
            : createFailure(created),
        );
      } catch (error) {
        if (refused.error) throw error;
        return failure('move-failed');
      } finally {
        moving.delete(workspaceId);
      }
    },
  };
}
