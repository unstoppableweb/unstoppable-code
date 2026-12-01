import type { EnsureOrgDefaultChatsRequest } from '@canopy/protocol/org-projects';
import { v1Route } from '@/lib/observability/api-route';
import {
  bearerErrorResponse,
  jsonError,
  readJsonBody,
  requireOrgProjectsApiUser,
} from '@/lib/tracked-workspaces/bearer-support';
import { ensureOrganizationDefaultChats } from '@/lib/tracked-workspaces/organization-default-chats';
import { isUuid } from '@/lib/uuid';

function parseRequest(value: unknown): EnsureOrgDefaultChatsRequest | null {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('organizationId' in value) ||
    typeof value.organizationId !== 'string' ||
    !isUuid(value.organizationId)
  ) {
    return null;
  }
  return { organizationId: value.organizationId };
}

export const POST = v1Route(
  'projects/default-chats',
  async (request: Request): Promise<Response> => {
    const auth = await requireOrgProjectsApiUser(request);
    if (!auth.ok) return auth.response;
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parsed = parseRequest(body.value);
    if (!parsed) return jsonError(400, 'organizationId must be a UUID');

    try {
      return Response.json(
        await ensureOrganizationDefaultChats(auth.user, parsed.organizationId),
      );
    } catch (error) {
      return bearerErrorResponse(error);
    }
  },
);
