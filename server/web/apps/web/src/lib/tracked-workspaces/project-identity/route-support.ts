import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { isMemorySyncEnabledForApiUser } from '@/lib/feature-flags/memory-sync';
import { parseJsonBody } from '@/lib/teams/route-support';
import { consumeOrgProjectBearerRateLimit } from '../bearer-rate-limit';
import { bearerErrorResponse, jsonError } from '../bearer-support';

/** Manifests carry up to 100 repositories and 64 KiB of portable config. */
export const PROJECT_IDENTITY_BODY_MAX_BYTES = 256 * 1024;

/**
 * Gate a cloud project identity route (CAN-5189): a signed-in, non-guest
 * desktop account inside the `canopy-memory-sync-enabled` rollout.
 * Outside it the route answers the 404 an unknown route would.
 */
export async function requireProjectIdentityApiUser(
  request: Request,
  access: 'read' | 'write',
): Promise<
  { ok: true; user: CurrentCanopyApiUser } | { ok: false; response: Response }
> {
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok)
    return { ok: false, response: jsonError(auth.status, auth.error) };
  if (isGuestPrincipal(auth.user) || auth.user.isServiceAccount)
    return {
      ok: false,
      response: jsonError(403, 'Sign in with a personal account'),
    };
  if (!(await isMemorySyncEnabledForApiUser(auth.user)))
    return { ok: false, response: jsonError(404, 'Not found') };
  const limit = consumeOrgProjectBearerRateLimit(
    auth.user.id,
    access === 'write' ? 'project-identity-write' : 'project-identity-read',
  );
  if (limit.limited)
    return {
      ok: false,
      response: Response.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: { 'Retry-After': String(limit.retryAfterSeconds) },
        },
      ),
    };
  return { ok: true, user: auth.user };
}

/** Read a bounded JSON body, then run `handle`, mapping service errors. */
export async function withProjectIdentityBody(
  request: Request,
  handle: (body: unknown) => Promise<unknown>,
): Promise<Response> {
  const body = await parseJsonBody(request, {
    maxBytes: PROJECT_IDENTITY_BODY_MAX_BYTES,
  });
  if (!body.ok) return body.response;
  try {
    return Response.json(await handle(body.body), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return bearerErrorResponse(error);
  }
}

/** Run a read, mapping service errors. */
export async function projectIdentityRead(
  read: () => Promise<unknown>,
): Promise<Response> {
  try {
    return Response.json(await read(), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    return bearerErrorResponse(error);
  }
}
