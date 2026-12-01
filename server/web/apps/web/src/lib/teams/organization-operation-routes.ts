import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import type { NextRequest } from 'next/server';
import {
  UpgradePersonalOrganizationRequestSchema,
  SendOrganizationInviteRequestSchema,
  ShareMemberProjectRequestSchema,
} from '@canopy/protocol/organizations';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCurrentSessionUser } from '@/lib/session-user';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { allowedClientOrigins } from '@/lib/backend-api/config';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import {
  isInviteLinksEnabledForApiUser,
  isInviteLinksEnabledForBrowserUser,
} from '@/lib/feature-flags/invites';
import {
  sendOrganizationInvite,
  readOrganizationInviteStatus,
} from '@/lib/invites/send-organization-invite';
import { InviteServiceError } from '@/lib/invite-service';
import { NO_SAVED_CARD_CODE } from '@/lib/billing-api-contracts';
import { BillingServiceError } from '@/lib/billing/billing-errors';
import { TrackedWorkspaceServiceError } from '@/lib/tracked-workspaces/errors';
import { shareMemberProjectWithOrganization } from '@/lib/tracked-workspaces/share-member-project';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import { loadOrgProjectDetail } from '@/lib/tracked-workspaces/tracked-workspace-service';
import { prisma } from '@/lib/prisma';
import { upgradePersonalOrganization } from './personal-organization-upgrade';
import { TeamServiceError } from './team-permissions';
import { isCanopyOrgProjectsEnabledForApiUser } from '@/lib/feature-flags/org-projects';
import { parseJsonBody } from './route-support';

type Transport = 'session' | 'bearer';
type Operation = 'upgrade' | 'invite' | 'share';
type Context = { params: Promise<{ orgId: string }> };
const refused = (status: number, error: string, code: string) =>
  Response.json({ error, code }, { status });
function allowed(userId: number, operation: Operation): boolean {
  return !consumeOrgProjectBearerRateLimit(
    userId,
    operation === 'upgrade'
      ? 'personal-organization-upgrade'
      : operation === 'invite'
        ? 'organization-invite'
        : 'member-project-share',
  ).limited;
}

async function authenticate(request: NextRequest, transport: Transport) {
  if (transport === 'bearer') {
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) return refused(auth.status, auth.error, 'forbidden');
    if (auth.user.isAnonymous || auth.user.isServiceAccount)
      return refused(
        403,
        'This operation requires a personal account',
        'forbidden',
      );
    return { kind: 'bearer' as const, user: auth.user };
  }
  // Cookie mutations keep the browser request bound to its public origin, or
  // to a client origin a split deployment trusts (`backendApiUrl` callers).
  const origin = request.headers.get('origin');
  const trustedOrigin =
    origin !== null &&
    (origin === getRequestOriginFromHeaders(request).origin ||
      allowedClientOrigins().includes(origin));
  if (
    !trustedOrigin &&
    (origin !== null || request.headers.get('sec-fetch-site') === 'cross-site')
  )
    return refused(403, 'Invalid request origin', 'forbidden');
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok)
    return refused(
      auth.response.status,
      'Authentication required',
      'forbidden',
    );
  if (auth.user.isAnonymous)
    return refused(
      403,
      'This operation requires a personal account',
      'forbidden',
    );
  return { kind: 'session' as const, user: auth.user };
}

function operationError(error: unknown): Response {
  if (error instanceof TeamServiceError)
    return refused(
      error.status,
      error.message,
      typeof error.details?.code === 'string'
        ? error.details.code
        : 'forbidden',
    );
  if (error instanceof TrackedWorkspaceServiceError)
    return refused(error.status, error.message, error.code);
  if (error instanceof InviteServiceError)
    return refused(error.status, error.message, 'invite_refused');
  if (error instanceof BillingServiceError)
    return refused(
      error.status,
      error.message,
      error.code ??
        (error.status === 409 && error.message === NO_SAVED_CARD_CODE
          ? NO_SAVED_CARD_CODE
          : 'invite_refused'),
    );
  throw error;
}

export function organizationOperationRoute(
  transport: Transport,
  operation: 'upgrade' | 'invite',
) {
  return async (request: NextRequest, context: Context): Promise<Response> => {
    const auth = await authenticate(request, transport);
    if (auth instanceof Response) return auth;
    if (!allowed(auth.user.id, operation))
      return refused(429, 'Too many requests', 'rate_limited');
    const parsed = await parseJsonBody(request, { maxBytes: 4096 });
    if (!parsed.ok)
      return refused(
        parsed.response.status,
        parsed.response.status === 413
          ? 'Request body is too large'
          : 'Request body must be valid JSON',
        'invalid_request',
      );
    const { orgId } = await context.params;
    try {
      if (operation === 'upgrade') {
        const body = UpgradePersonalOrganizationRequestSchema.safeParse(
          parsed.body,
        );
        if (!body.success || body.data.organizationId !== orgId)
          return refused(400, 'Invalid promotion request', 'invalid_request');
        return Response.json(
          await upgradePersonalOrganization(auth.user, body.data),
        );
      }
      const body = SendOrganizationInviteRequestSchema.safeParse(parsed.body);
      if (!body.success)
        return refused(400, 'Invalid invitation request', 'invalid_request');
      const enabled =
        auth.kind === 'bearer'
          ? await isInviteLinksEnabledForApiUser(auth.user)
          : await isInviteLinksEnabledForBrowserUser(auth.user);
      if (!enabled)
        return refused(403, 'Invite links are disabled', 'forbidden');
      const outcome = await sendOrganizationInvite(
        auth.user,
        {
          ...body.data,
          organizationId: orgId,
          createdIp: resolveTrustedClientIp(request),
        },
        { request },
      );
      return Response.json(
        { status: outcome.delivery, inviteId: outcome.invite.id },
        { status: 201 },
      );
    } catch (error) {
      return operationError(error);
    }
  };
}

export async function readMemberProjectSharingRoute(
  request: NextRequest,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const auth = await authenticate(request, 'bearer');
  if (auth instanceof Response) return auth;
  if (
    auth.kind !== 'bearer' ||
    !(await isCanopyOrgProjectsEnabledForApiUser(auth.user))
  )
    return refused(404, 'Project not found', 'not_found');
  // Status reads must not spend the mutation tokens needed by the share POST.
  try {
    const access = await resolveTrackedWorkspaceAccess(
      auth.user,
      (await context.params).projectId,
      'ADMINISTER',
    );
    if (
      !access.ok ||
      !access.membership ||
      access.workspace.source !== 'MEMBER'
    )
      return refused(404, 'Project not found', 'not_found');
    return Response.json(
      await loadOrgProjectDetail(
        prisma,
        access.workspace.id,
        auth.user.id,
        true,
        access.capabilities.manageCloud,
      ),
    );
  } catch (error) {
    return operationError(error);
  }
}

export async function shareMemberProjectRoute(
  request: NextRequest,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const auth = await authenticate(request, 'bearer');
  if (auth instanceof Response) return auth;
  if (
    auth.kind !== 'bearer' ||
    !(await isCanopyOrgProjectsEnabledForApiUser(auth.user))
  )
    return refused(404, 'Project not found', 'not_found');
  if (!allowed(auth.user.id, 'share'))
    return refused(429, 'Too many requests', 'rate_limited');
  const parsed = await parseJsonBody(request, { maxBytes: 4096 });
  if (!parsed.ok)
    return refused(
      parsed.response.status,
      parsed.response.status === 413
        ? 'Request body is too large'
        : 'Request body must be valid JSON',
      'invalid_request',
    );
  const body = ShareMemberProjectRequestSchema.safeParse(parsed.body);
  if (!body.success || body.data.projectId !== (await context.params).projectId)
    return refused(400, 'Invalid sharing request', 'invalid_request');
  try {
    return Response.json(
      await shareMemberProjectWithOrganization(auth.user, body.data),
    );
  } catch (error) {
    return operationError(error);
  }
}

export async function organizationInviteStatusRoute(
  request: NextRequest,
  context: Context,
): Promise<Response> {
  const auth = await authenticate(request, 'bearer');
  if (auth instanceof Response) return auth;
  if (
    auth.kind !== 'bearer' ||
    !(await isInviteLinksEnabledForApiUser(auth.user))
  )
    return refused(403, 'Invite links are disabled', 'forbidden');
  if (!allowed(auth.user.id, 'invite'))
    return refused(429, 'Too many requests', 'rate_limited');
  try {
    return Response.json(
      await readOrganizationInviteStatus(
        auth.user,
        (await context.params).orgId,
        request.nextUrl.searchParams.get('email') ?? '',
      ),
    );
  } catch (error) {
    return operationError(error);
  }
}
