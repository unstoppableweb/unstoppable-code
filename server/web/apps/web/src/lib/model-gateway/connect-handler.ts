import { z } from 'zod';
import { aiGatewayConnectSchema } from '@canopy/protocol/model-gateway';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody, teamErrorResponse } from '@/lib/teams/route-support';
import { authorizeGatewayConnection } from './service';
import { discoverPublicGateway } from './discovery';

/** The request body is never attached to errors or observability. */
export async function handleGatewayConnect(
  request: Request,
  kind: 'personal' | 'organization',
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const body = await parseJsonBody(request, { maxBytes: 32 * 1024 });
  if (!body.ok) return body.response;
  const schema =
    kind === 'personal'
      ? aiGatewayConnectSchema.extend({ expectedOrganizationId: z.uuid() })
      : aiGatewayConnectSchema.extend({ organizationId: z.uuid() });
  const input = schema.safeParse(body.body);
  if (!input.success)
    return jsonError(400, 'AI gateway connection request is invalid.');
  const data = input.data;
  const scope =
    'expectedOrganizationId' in data
      ? ({
          kind: 'personal',
          expectedOrganizationId: data.expectedOrganizationId,
        } as const)
      : ({
          kind: 'organization',
          organizationId: data.organizationId,
        } as const);
  try {
    await authorizeGatewayConnection(auth.user, scope);
    const result = await discoverPublicGateway(data);
    await authorizeGatewayConnection(auth.user, scope);
    return Response.json(result, {
      headers: { 'cache-control': 'private, no-store' },
    });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
