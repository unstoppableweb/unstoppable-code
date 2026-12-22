import {
  CORE_ORG_PROJECT_MEMBER_MULTI_REPO_INSTRUCTION_DEFINITIONS,
  type CoreOrgProjectConversionErrorCode,
  type CoreOrgProjectFolderInspectResult,
  type CoreOrgProjectMemberMultiRepoCreateParams,
  type CoreOrgProjectMemberMultiRepoCreateResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';

export type CoreOrgMemberMultiRepoConversionResult =
  | {
      readonly ok: true;
      readonly workspaceId: string;
      readonly organizationProjectId: string;
    }
  | {
      readonly ok: false;
      readonly code: CoreOrgProjectConversionErrorCode;
    };

export interface CoreOrgMemberMultiRepoDeps {
  eligible(organizationId: string, signal: AbortSignal): Promise<boolean>;
  inspect(
    organizationId: string,
    folderPath: string,
    signal: AbortSignal,
  ): Promise<CoreOrgProjectFolderInspectResult>;
  workspace: {
    create(name: string, signal: AbortSignal): Promise<string>;
    importFolder(folderPath: string, signal: AbortSignal): Promise<string>;
    remove(
      workspaceId: string,
      options: { readonly sourceRepo: boolean },
      signal: AbortSignal,
    ): Promise<void>;
  };
  materialization: {
    adoptMultiRepoWorkspace(
      request: {
        readonly workspaceId: string;
        readonly organizationId: string;
      },
      options: {
        readonly memberCreated: true;
        readonly privateMemory?: boolean;
      },
      signal: AbortSignal,
    ): Promise<CoreOrgMemberMultiRepoConversionResult>;
  };
}

export interface CoreOrgMemberMultiRepoService {
  create(
    request: CoreOrgProjectMemberMultiRepoCreateParams,
    signal: AbortSignal,
  ): Promise<CoreOrgProjectMemberMultiRepoCreateResult>;
}

type LocalOrigin = 'existing' | 'created' | 'imported';

/**
 * Refusals the organization gave before it made anything: the local project
 * this create added has nothing to resume, so it is removed again.
 */
const NOTHING_CREATED: readonly CoreOrgProjectConversionErrorCode[] = [
  'disabled',
  'member-project-limit',
  'repository-mismatch',
  'unsupported-workspace',
];

/**
 * Portable core orchestration for creating a member's multi-repo organization
 * project (CAN-3546 / CAN-9912):
 * - Create new: creates an empty multi-repo workspace and binds it through
 *   materialization.
 * - Existing folder: re-inspects the folder against the organization catalog,
 *   reuses an existing Personal multi-repo workspace or imports the folder,
 *   then binds it.
 * - Resume (`localWorkspaceId`): binds an existing unbound local workspace
 *   without creating a duplicate.
 * - Refusal rollback: removes newly created/imported local workspaces when the
 *   organization refuses before creating anything (`NOTHING_CREATED`).
 */
export function createCoreOrgMemberMultiRepoService(
  deps: CoreOrgMemberMultiRepoDeps,
): CoreOrgMemberMultiRepoService {
  async function bind(
    organizationId: string,
    workspaceId: string,
    origin: LocalOrigin,
    privateMemory: boolean | undefined,
    signal: AbortSignal,
  ): Promise<CoreOrgProjectMemberMultiRepoCreateResult> {
    let result: CoreOrgMemberMultiRepoConversionResult;
    try {
      result = await deps.materialization.adoptMultiRepoWorkspace(
        { workspaceId, organizationId },
        {
          memberCreated: true,
          ...(privateMemory !== undefined ? { privateMemory } : {}),
        },
        signal,
      );
    } catch {
      result = { ok: false, code: 'conversion-failed' };
    }
    if (result.ok) {
      return {
        ok: true,
        organizationProjectId: result.organizationProjectId,
        localWorkspaceId: result.workspaceId,
      };
    }
    const discard =
      origin !== 'existing' && NOTHING_CREATED.includes(result.code);
    if (discard) {
      await deps.workspace
        .remove(workspaceId, { sourceRepo: origin === 'created' }, signal)
        .catch((): void => undefined);
    }
    switch (result.code) {
      case 'member-project-limit':
        return { ok: false, code: 'limit-reached' };
      case 'repository-mismatch':
        return { ok: false, code: 'refused', reason: 'outside-organization' };
      case 'disabled':
        return { ok: false, code: 'unavailable' };
      default:
        return discard
          ? { ok: false, code: 'create-failed' }
          : {
              ok: false,
              code: 'setup-failed',
              localWorkspaceId: workspaceId,
              conversionCode: result.code,
            };
    }
  }

  async function createNew(
    request: CoreOrgProjectMemberMultiRepoCreateParams,
    signal: AbortSignal,
  ): Promise<CoreOrgProjectMemberMultiRepoCreateResult> {
    const name = request.name.trim();
    if (!name) return { ok: false, code: 'create-failed' };
    const workspaceId = await deps.workspace.create(name, signal);
    return bind(
      request.organizationId,
      workspaceId,
      'created',
      request.privateMemory,
      signal,
    );
  }

  async function fromFolder(
    request: CoreOrgProjectMemberMultiRepoCreateParams,
    folderPath: string,
    signal: AbortSignal,
  ): Promise<CoreOrgProjectMemberMultiRepoCreateResult> {
    const inspection = await deps.inspect(
      request.organizationId,
      folderPath,
      signal,
    );
    if (inspection.kind === 'refused') {
      return {
        ok: false,
        code: 'refused',
        reason: inspection.reason,
        ...(inspection.repositories
          ? { repositories: inspection.repositories }
          : {}),
      };
    }
    if (inspection.kind !== 'multi-repo') {
      return { ok: false, code: 'create-failed' };
    }
    if (inspection.personalWorkspaceId !== undefined) {
      return bind(
        request.organizationId,
        inspection.personalWorkspaceId,
        'existing',
        request.privateMemory,
        signal,
      );
    }
    const workspaceId = await deps.workspace.importFolder(folderPath, signal);
    return bind(
      request.organizationId,
      workspaceId,
      'imported',
      request.privateMemory,
      signal,
    );
  }

  return {
    async create(
      request,
      signal,
    ): Promise<CoreOrgProjectMemberMultiRepoCreateResult> {
      try {
        if (!(await deps.eligible(request.organizationId, signal))) {
          return { ok: false, code: 'unavailable' };
        }
        if (request.localWorkspaceId !== undefined) {
          return await bind(
            request.organizationId,
            request.localWorkspaceId,
            'existing',
            request.privateMemory,
            signal,
          );
        }
        if (request.folderPath !== undefined) {
          return await fromFolder(request, request.folderPath, signal);
        }
        return await createNew(request, signal);
      } catch {
        return { ok: false, code: 'create-failed' };
      }
    },
  };
}

export function createCoreOrgMemberMultiRepoModule(
  deps: (
    params: CoreOrgProjectMemberMultiRepoCreateParams,
  ) => CoreOrgMemberMultiRepoDeps,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.orgProject.memberMultiRepo',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_ORG_PROJECT_MEMBER_MULTI_REPO_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.orgProject.memberMultiRepo.create': (params, context) =>
          createCoreOrgMemberMultiRepoService(deps(params)).create(
            params,
            context.signal,
          ),
      },
      streams: {},
    },
  });
}
