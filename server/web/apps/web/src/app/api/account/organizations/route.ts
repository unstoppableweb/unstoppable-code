import { accountRoute } from '@/lib/observability/api-route';
import {
  createOrganization,
  listOrganizationsForUser,
} from '@/lib/teams/team-service';
import {
  parseJsonBody,
  readString,
  teamErrorResponse,
} from '@/lib/teams/route-support';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export const GET = accountRoute(
  'organizations',
  async (request: Request): Promise<Response> => {
    const query = new URL(request.url).searchParams;
    const expectedAccountId = query.get('expectedAccountId');
    const authResult = await getCurrentSessionUser(
      request,
      expectedAccountId === null ? undefined : { disableCookieCache: true },
    );
    if (!authResult.ok) return authResult.response;
    if (
      expectedAccountId !== null &&
      String(authResult.user.id) !== expectedAccountId
    )
      return jsonError(409, 'The signed-in account changed.');
    // Sharing callers can opt into advisory entitlement reads.
    const include = query.getAll('include');
    const organizations = await listOrganizationsForUser(authResult.user, {
      includeSharingAccess: include.includes('sharingAccess'),
    });
    // `organizations` keeps excluding the personal organization; mobile reads
    // this separate id to open Personal Activity through the org feed route.
    const personalOrganizationId = authResult.user.isAnonymous
      ? null
      : authResult.user.personalOrganizationExternalId;
    return Response.json({
      organizations,
      ...(personalOrganizationId ? { personalOrganizationId } : {}),
    });
  },
);

export const POST = accountRoute(
  'organizations',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return parsed.response;
    }

    const name = readString(parsed.body, 'name');
    if (name === null) {
      return jsonError(400, 'name must be a string');
    }

    try {
      const detail = await createOrganization(authResult.user, {
        name: name ?? '',
      });
      return Response.json(detail, { status: 201 });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
