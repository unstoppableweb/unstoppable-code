import { v1Route } from '@/lib/observability/api-route';
import {
  requireOrgProjectsApiUser,
  bearerErrorResponse,
} from '@/lib/tracked-workspaces/bearer-support';
import { parseJsonBody } from '@/lib/teams/route-support';
import { consumeOrgProjectBearerRateLimit } from '@/lib/tracked-workspaces/bearer-rate-limit';
import { isMemorySyncEnabledForApiUser } from '@/lib/feature-flags/memory-sync';
import {
  getPersonalCatalogGeneration,
  registerPersonalCatalog,
  removePersonalCatalog,
} from '@/lib/tracked-workspaces/personal-catalog-service';

async function handle(request: Request): Promise<Response> {
  const auth = await requireOrgProjectsApiUser(request);
  if (!auth.ok) return auth.response;
  if (auth.user.isAnonymous || auth.user.isServiceAccount)
    return Response.json(
      { error: 'Sign in with a personal account' },
      { status: 403 },
    );
  const limit = consumeOrgProjectBearerRateLimit(
    auth.user.id,
    'personal-registration',
  );
  if (limit.limited)
    return Response.json(
      { error: 'Too many requests' },
      {
        status: 429,
        headers: { 'Retry-After': String(limit.retryAfterSeconds) },
      },
    );
  try {
    if (request.method === 'GET')
      return Response.json(await getPersonalCatalogGeneration(auth.user), {
        headers: { 'Cache-Control': 'no-store' },
      });
    if (request.method === 'DELETE')
      return Response.json(await removePersonalCatalog(auth.user));
    const body = await parseJsonBody(request, { maxBytes: 256 * 1024 });
    if (!body.ok) return body.response;
    // Duplicate Personal projects merge only inside the memory sync rollout,
    // which gates project identity (CAN-5189).
    return Response.json(
      await registerPersonalCatalog(auth.user, body.body, {
        mergeDuplicates: await isMemorySyncEnabledForApiUser(auth.user),
      }),
    );
  } catch (error) {
    return bearerErrorResponse(error);
  }
}
export const GET = v1Route('projects/personal/registrations', handle);
export const PUT = v1Route('projects/personal/registrations', handle);
export const DELETE = v1Route('projects/personal/registrations', handle);
