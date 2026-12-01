import 'server-only';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { buildApiUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isDesktopCloudChatsEnabledFor } from '@/lib/feature-flags/desktop-cloud-chats';
import { isMcpAccountConnectionsEnabledFor } from '@/lib/feature-flags/mcp-account-connections';
import {
  DesktopConnectionError,
  desktopServerSchema,
  upsertDesktopConnection,
} from './desktop-connections';

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * `POST /api/v1/mcp-connections/desktop` (CAN-6176): "Allow in cloud chats"
 * for one of this desktop's servers. Only a desktop key may call it, so the
 * key that records the row is the desktop that serves it.
 */
export async function desktopConnectionRoute(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  const { user } = auth;
  if (
    user.apiKeySource !== 'OAUTH_DESKTOP' ||
    user.isAnonymous ||
    user.isServiceAccount
  )
    return json({ error: 'forbidden' }, 403);
  const context = buildApiUserFeatureFlagContext(user);
  if (
    !(await isMcpAccountConnectionsEnabledFor(context)) ||
    !(await isDesktopCloudChatsEnabledFor(context))
  )
    return json({ error: 'not_found' }, 404);
  const brandRuntime = await requireBrandForRequest(request);
  if (brandRuntime instanceof Response) return brandRuntime;
  const read = await readJsonObjectBody(request);
  if (!read.ok) return read.response;
  const input = desktopServerSchema.safeParse(read.body);
  if (!input.success) return json({ error: 'invalid_request' }, 400);
  try {
    const connection = await upsertDesktopConnection(
      user,
      { apiKeyId: user.apiKeyId, brandKey: brandRuntime.id },
      input.data,
    );
    return json({ connection });
  } catch (error) {
    if (error instanceof DesktopConnectionError)
      return json({ error: error.code }, error.status);
    throw error;
  }
}
