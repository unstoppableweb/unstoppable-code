import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { isModelLibraryRequiresPurchaseForBrowserUser } from '@/lib/feature-flags/model-library';
import { AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE } from '@canopy/protocol';
import {
  loadCloudModelCatalogForUser,
  type CloudModelCatalogResponse,
} from '@/lib/cloud/model-catalog';
import {
  CloudNotFoundError,
  CloudOwnerOrganizationNotFoundError,
  getOwnedWorkspace,
  resolveCloudWorkspaceOwnerOrganization,
} from '@/lib/cloud/cloud-service';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import {
  verifiedWorkOwnerForWorkspace,
  type VerifiedWorkOwner,
} from '@/lib/work-owner/verified-work-owner';
import { resolvePolicyOwner } from '@/lib/model-policy/model-policy-service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { CLOUD_MODELS_PROVIDER_KEY_PARAM } from '@canopy/protocol/models';

async function ownedWorkspaceOrNotFound(
  userId: number,
  workspaceId: string,
  request: Request,
): Promise<Awaited<ReturnType<typeof getOwnedWorkspace>> | Response> {
  try {
    return await getOwnedWorkspace(userId, workspaceId, request);
  } catch (error: unknown) {
    if (error instanceof CloudNotFoundError) {
      return jsonError(404, 'workspace not found');
    }
    throw error;
  }
}

function workOwnerNotMemberResponse(): Response {
  return Response.json(
    {
      error: {
        code: 'work_owner_not_member',
        message: AI_CREDITS_WORK_OWNER_REFUSED_MESSAGE,
      },
    },
    { status: 403 },
  );
}

/**
 * `GET /api/cloud/models[?workspaceId=|?organizationId=][&providerKeyModels=1]`;
 * shared with the first screen (see `workspaces.ts`).
 */
export async function respondCloudModels(request: Request): Promise<Response> {
  const catalog = await loadCloudModels(request);
  return catalog instanceof Response ? catalog : Response.json(catalog);
}

/** The catalog `respondCloudModels` serves, or its error response. */
export async function loadCloudModels(
  request: Request,
): Promise<CloudModelCatalogResponse | Response> {
  const auth = await getCurrentSessionUser(request, {
    allowAnonymous: true,
  });
  if (!auth.ok) return auth.response;
  const searchParams = new URL(request.url).searchParams;
  const workspaceId = searchParams.get('workspaceId');
  const organizationId = searchParams.get('organizationId');
  if (workspaceId && organizationId) {
    return Response.json(
      {
        error: {
          code: 'invalid_request',
          message: 'Choose either a workspace or an organization.',
        },
      },
      { status: 400 },
    );
  }
  const workspace = workspaceId
    ? await ownedWorkspaceOrNotFound(auth.user.id, workspaceId, request)
    : undefined;
  if (workspace instanceof Response) return workspace;
  if (workspace) {
    await assertCloudWorkOwner(auth.user, workspace.ownerOrganization);
  }
  let organizationOwner: VerifiedWorkOwner | undefined;
  if (organizationId) {
    try {
      organizationOwner = {
        kind: 'organization',
        id: await resolveCloudWorkspaceOwnerOrganization(
          auth.user.id,
          organizationId,
        ),
        externalId: organizationId.toLowerCase(),
      };
    } catch (error: unknown) {
      if (error instanceof CloudOwnerOrganizationNotFoundError) {
        return workOwnerNotMemberResponse();
      }
      throw error;
    }
  }
  const verifiedOwner = workspace
    ? verifiedWorkOwnerForWorkspace(workspace.ownerOrganization)
    : organizationOwner;
  const owner = verifiedOwner
    ? await resolvePolicyOwner(auth.user, verifiedOwner)
    : undefined;
  const modelLibrary = await createModelLibraryAccessResolver(
    { id: auth.user.id, isGuest: auth.user.isAnonymous },
    () => isModelLibraryRequiresPurchaseForBrowserUser(auth.user),
  )(verifiedOwner ?? { kind: 'personal' });
  return loadCloudModelCatalogForUser(auth.user.id, {
    // Own-key rows only for a caller that asks: an older client would show a
    // `byok/` row as an ordinary credits model. Desktop never asks.
    providerKeyModels:
      searchParams.get(CLOUD_MODELS_PROVIDER_KEY_PARAM) === '1',
    // Any locked owner, guest or not, runs the allowlisted default when no
    // model is named, so that is the default this listing displays. The
    // persona default would be a locked row the client then sends back.
    guestDisplayDefault: modelLibrary !== 'unlocked',
    modelLibrary,
    ...(verifiedOwner ? { owner } : {}),
    workOwner: verifiedOwner,
  });
}
