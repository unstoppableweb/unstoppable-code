import {
  cloudLatencyContext,
  measureCloudLatency,
  recordCloudLatency,
} from '@/lib/cloud/cloud-latency';
import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudWorkspaces } from '@/lib/cloud/read-responses/workspaces';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  CloudAccountProvisioningError,
  CloudOwnerOrganizationNotFoundError,
  createWorkspace,
  provisionFirstWorkspace,
  resolveCloudWorkspaceOwnerOrganization,
} from '@/lib/cloud/cloud-service';
import {
  seedCuratedBlueprintWorkspace,
  seedSharedWorkspaceTemplateWorkspace,
  WorkspaceTemplateServiceError,
} from '@/lib/workspace-templates/workspace-template-service';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { isUuid } from '@/lib/uuid';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import {
  CLOUD_REPOSITORY_RETRY_AFTER_SECONDS,
  createRepositoryWorkspace,
  type CloudRepositoryCreateDisposition,
} from '@/lib/cloud/cloud-repositories';
import {
  CLOUD_WORKSPACE_NAME_MAX_LENGTH,
  isCloudRepositoryCreateBody,
  parseCloudRepositoryCreateRequest,
} from '@/lib/cloud/cloud-repository-contracts';
import { CloudRepositoryError } from '@/lib/cloud/cloud-repository-errors';
import { cloudRepositoryErrorResponse } from '@/lib/cloud/cloud-repository-responses';
import { cloudRepositoryRouteErrorResponse } from '@/lib/cloud/cloud-repository-route';
import { gitHubCloudJson } from '@/lib/github/cloud-connection-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type OwnerOrganizationParse =
  | { readonly ok: true; readonly externalId: string | null }
  | { readonly ok: false; readonly response: Response };

function readOwnerOrganization(
  body: Record<string, unknown>,
): OwnerOrganizationParse {
  const value = body.ownerOrganizationId;
  if (value === undefined || value === null) {
    return { ok: true, externalId: null };
  }
  if (typeof value !== 'string' || !isUuid(value)) {
    return {
      ok: false,
      response: jsonError(400, 'ownerOrganizationId must be a UUID'),
    };
  }
  return { ok: true, externalId: value.toLowerCase() };
}

const REPOSITORY_CREATE_STATUS: Readonly<
  Record<CloudRepositoryCreateDisposition, number>
> = { created: 201, replayed: 200, pending: 202 };

async function createRepositoryProject(
  user: CurrentAccountUser,
  body: Readonly<Record<string, unknown>>,
): Promise<Response> {
  if (!isCloudGitEnabled()) {
    return cloudRepositoryErrorResponse(
      new CloudRepositoryError('cloud-repository-disabled'),
    );
  }
  const parsed = parseCloudRepositoryCreateRequest(body);
  if (!parsed.ok) {
    return cloudRepositoryErrorResponse(new CloudRepositoryError(parsed.code));
  }
  try {
    if (parsed.request.ownerOrganizationId !== null) {
      await resolveCloudWorkspaceOwnerOrganization(
        user.id,
        parsed.request.ownerOrganizationId,
      );
    }
    const { workspace, repository, disposition } =
      await createRepositoryWorkspace(user, parsed.request);
    return gitHubCloudJson(
      { workspace, repository },
      {
        status: REPOSITORY_CREATE_STATUS[disposition],
        headers:
          disposition === 'pending'
            ? { 'Retry-After': String(CLOUD_REPOSITORY_RETRY_AFTER_SECONDS) }
            : {},
      },
    );
  } catch (error) {
    if (error instanceof CloudOwnerOrganizationNotFoundError) {
      return gitHubCloudJson(
        { error: { code: error.code, message: error.message } },
        {
          status: 404,
          headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
        },
      );
    }
    return cloudRepositoryRouteErrorResponse(error, {
      endpoint: 'workspaces',
      method: 'POST',
    });
  }
}

export const GET = cloudRoute('workspaces', respondCloudWorkspaces);

export const POST = cloudRoute('workspaces', async (request: Request) => {
  return cloudLatencyContext(request, async () => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;

    const parsed = await readJsonObjectBody(request);
    if (!parsed.ok) return parsed.response;
    if (isCloudRepositoryCreateBody(parsed.body)) {
      return createRepositoryProject(auth.user, parsed.body);
    }
    const name =
      typeof parsed.body.name === 'string' ? parsed.body.name.trim() : '';
    const externalId =
      typeof parsed.body.externalId === 'string'
        ? parsed.body.externalId
        : undefined;
    const firstWorkspaceOnly = parsed.body.firstWorkspaceOnly === true;
    const blueprintExternalId =
      typeof parsed.body.blueprintExternalId === 'string'
        ? parsed.body.blueprintExternalId
        : undefined;
    const blueprintContentHash =
      typeof parsed.body.blueprintContentHash === 'string'
        ? parsed.body.blueprintContentHash
        : undefined;
    const blueprintSeed =
      parsed.body.blueprintSeed === 'shared' ? 'shared' : 'curated';
    if (
      (blueprintExternalId === undefined) !==
      (blueprintContentHash === undefined)
    ) {
      return jsonError(
        400,
        'blueprintExternalId and blueprintContentHash must be provided together',
      );
    }
    if (name.length === 0) return jsonError(400, 'name is required');
    if (name.length > CLOUD_WORKSPACE_NAME_MAX_LENGTH)
      return jsonError(400, 'name too long');
    const owner = readOwnerOrganization(parsed.body);
    if (!owner.ok) return owner.response;

    try {
      const ownerOrganizationId =
        owner.externalId === null
          ? null
          : await resolveCloudWorkspaceOwnerOrganization(
              auth.user.id,
              owner.externalId,
            );
      if (blueprintExternalId && blueprintContentHash) {
        const seeded =
          blueprintSeed === 'shared'
            ? await seedSharedWorkspaceTemplateWorkspace(
                auth.user,
                blueprintExternalId,
                blueprintContentHash,
                name,
                externalId,
                ownerOrganizationId,
              )
            : await seedCuratedBlueprintWorkspace(
                auth.user,
                blueprintExternalId,
                blueprintContentHash,
                name,
                externalId,
                ownerOrganizationId,
              );
        return Response.json(
          {
            workspace: seeded.workspace,
            unresolvedRefs: seeded.unresolvedRefs,
          },
          { status: 201 },
        );
      }
      if (firstWorkspaceOnly) {
        const { workspace, created } = await measureCloudLatency(
          'first_workspace_create',
          {},
          () =>
            provisionFirstWorkspace(auth.user.id, name, ownerOrganizationId),
        );
        return Response.json({ workspace }, { status: created ? 201 : 200 });
      }
      const workspace = await measureCloudLatency('workspace_create', {}, () =>
        createWorkspace(auth.user.id, {
          name,
          externalId,
          ownerOrganizationId,
        }),
      );
      recordCloudLatency('workspace_response_ready', {
        workspaceId: workspace.externalId,
      });
      return Response.json({ workspace }, { status: 201 });
    } catch (error) {
      if (error instanceof CloudOwnerOrganizationNotFoundError) {
        return Response.json(
          { error: { code: error.code, message: error.message } },
          { status: 404 },
        );
      }
      if (error instanceof WorkspaceTemplateServiceError) {
        return Response.json(
          {
            error: {
              ...(error.status === 409
                ? { code: 'workspace_template_share_changed' }
                : {}),
              message: error.message,
            },
          },
          { status: error.status },
        );
      }
      if (error instanceof WorkOwnerRefusedError) {
        return Response.json(
          { error: { code: error.code, message: error.message } },
          {
            status: error.status,
            headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
          },
        );
      }
      if (error instanceof CloudAccountProvisioningError) {
        return Response.json(
          { error: { code: error.code, message: error.message } },
          {
            status: 503,
            headers: { 'Retry-After': String(error.retryAfterSeconds) },
          },
        );
      }
      throw error;
    }
  });
});
