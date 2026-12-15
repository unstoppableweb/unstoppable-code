import { z } from 'zod';
import {
  aiGatewayCreateFields,
  aiGatewayListRevisionField,
  aiGatewayPatchFields,
  aiGatewayRevisionField,
  personalAiGatewayScopeField,
} from '@canopy/protocol/model-gateway';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import {
  createAiGateway,
  listAiGateways,
  makeDefaultAiGateway,
  removeAiGateway,
  updateAiGateway,
  type AiGatewayListScope,
} from './gateway-list-service';

/** Which owner a request names: the caller's Personal, or an organization. */
export type AiGatewayRouteOwner =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

/**
 * The routes behind `*.settings.ai-gateways.*` (CAN-10011): auth, request
 * shape and the response, over the gateway list service. Personal writes
 * carry `expectedOrganizationId`, so a Personal promoted since the page loaded
 * is refused rather than written.
 */
export type AiGatewayRouteAction =
  | { kind: 'collection' }
  | { kind: 'gateway'; gatewayId: string }
  | { kind: 'default'; gatewayId: string };

const gatewayIdSchema = z.uuid();
const MAX_BODY_BYTES = 512 * 1024;

function invalid(): Response {
  return jsonError(400, 'AI gateway update is invalid.');
}

/** A write's fields; Personal also names the organization it expects. */
function writeSchema<T extends z.ZodRawShape>(fields: T) {
  return z.strictObject({
    expectedOrganizationId:
      personalAiGatewayScopeField.expectedOrganizationId.optional(),
    ...fields,
  });
}

/** The write's scope, or null when the body names the wrong one. */
function writeScope(
  owner: AiGatewayRouteOwner,
  expectedOrganizationId: string | undefined,
): AiGatewayListScope | null {
  if (owner.kind === 'organization')
    return expectedOrganizationId === undefined ? owner : null;
  return expectedOrganizationId === undefined
    ? null
    : { kind: 'personal', expectedOrganizationId };
}

async function respond(
  request: Request,
  owner: AiGatewayRouteOwner,
  action: AiGatewayRouteAction,
  user: { id: number },
): Promise<Response> {
  const method = request.method;
  if (action.kind === 'collection' && method === 'GET')
    return Response.json(
      await listAiGateways(
        user,
        owner.kind === 'personal' ? { kind: 'personal' } : owner,
      ),
    );
  if (
    action.kind !== 'collection' &&
    !gatewayIdSchema.safeParse(action.gatewayId).success
  )
    return jsonError(404, 'AI gateway not found.');
  if (method === 'DELETE' && action.kind === 'gateway') {
    const url = new URL(request.url);
    const query = Object.fromEntries(url.searchParams);
    const input = writeSchema(aiGatewayRevisionField).safeParse(query);
    const scope = input.success
      ? writeScope(owner, input.data.expectedOrganizationId)
      : null;
    if (!input.success || scope === null) return invalid();
    return Response.json(
      await removeAiGateway(
        user,
        scope,
        action.gatewayId,
        input.data.expectedRevision,
      ),
    );
  }
  const body = await parseJsonBody(request, { maxBytes: MAX_BODY_BYTES });
  if (!body.ok) return body.response;
  if (method === 'POST' && action.kind === 'collection') {
    const input = writeSchema({
      ...aiGatewayListRevisionField,
      ...aiGatewayCreateFields,
    }).safeParse(body.body);
    const scope = input.success
      ? writeScope(owner, input.data.expectedOrganizationId)
      : null;
    if (!input.success || scope === null) return invalid();
    const {
      expectedListRevision,
      displayName,
      baseUrl,
      kind,
      models,
      enabled,
    } = input.data;
    return Response.json(
      await createAiGateway(user, scope, expectedListRevision, {
        displayName,
        baseUrl,
        kind,
        models,
        enabled,
      }),
    );
  }
  if (method === 'PATCH' && action.kind === 'gateway') {
    const input = writeSchema({
      ...aiGatewayRevisionField,
      ...aiGatewayPatchFields,
    }).safeParse(body.body);
    const scope = input.success
      ? writeScope(owner, input.data.expectedOrganizationId)
      : null;
    if (!input.success || scope === null) return invalid();
    const { expectedRevision, displayName, baseUrl, kind, models, enabled } =
      input.data;
    // An update must change something.
    if (
      [displayName, baseUrl, kind, models, enabled].every(
        (field) => field === undefined,
      )
    )
      return invalid();
    return Response.json(
      await updateAiGateway(user, scope, action.gatewayId, expectedRevision, {
        displayName,
        baseUrl,
        kind,
        models,
        enabled,
      }),
    );
  }
  if (method === 'POST' && action.kind === 'default') {
    const input = writeSchema(aiGatewayListRevisionField).safeParse(body.body);
    const scope = input.success
      ? writeScope(owner, input.data.expectedOrganizationId)
      : null;
    if (!input.success || scope === null) return invalid();
    return Response.json(
      await makeDefaultAiGateway(
        user,
        scope,
        action.gatewayId,
        input.data.expectedListRevision,
      ),
    );
  }
  return jsonError(405, 'Method not allowed.');
}

export async function handleAiGateways(
  request: Request,
  owner: AiGatewayRouteOwner,
  action: AiGatewayRouteAction,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  try {
    const response = await respond(request, owner, action, auth.user);
    response.headers.set('cache-control', 'private, no-store');
    return response;
  } catch (error) {
    return teamErrorResponse(error);
  }
}
