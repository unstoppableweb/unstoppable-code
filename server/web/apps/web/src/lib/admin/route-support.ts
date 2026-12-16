import { jsonError } from '@/lib/session-user';
import { requireAdmin, type AdminPrincipal } from '@/lib/admin/require-admin';
import { isSelfhostProfile } from '@/lib/config/env';
import { z } from 'zod';

export type RequireAdminApiResult =
  | { ok: true; principal: AdminPrincipal }
  | { ok: false; response: Response };

/** Universal transport-level guard for every `/api/admin/**` route. */
export async function requireAdminApi(
  request: Request,
  options?: Parameters<typeof requireAdmin>[1],
): Promise<RequireAdminApiResult> {
  const auth = await requireAdmin(request, options);
  if (!auth.ok) {
    return {
      ok: false,
      response: jsonError(auth.status, auth.error),
    };
  }
  return auth;
}

/**
 * Guard for admin tools that operate UD's hosted service (notification
 * campaigns, cloud-run support), which have no meaning on a self-hosted
 * server (CAN-8123). Keeps the universal guard's 401 and 403, then answers
 * 404 under the self-host profile so the surface's existence is not leaked.
 */
export async function requireHostedOperationsAdminApi(
  request: Request,
): Promise<RequireAdminApiResult> {
  const auth = await requireAdminApi(request);
  if (!auth.ok) return auth;
  if (isSelfhostProfile()) {
    return { ok: false, response: jsonError(404, 'Not found') };
  }
  return auth;
}

/**
 * Restricts service-account management to human admins while preserving the
 * universal admin guard's authentication and authorization responses.
 *
 * `isServiceAccount` is populated by the API-auth backend.
 */
export async function requireHumanAdminApi(
  request: Request,
): Promise<RequireAdminApiResult> {
  const auth = await requireAdminApi(request);
  if (!auth.ok) return auth;

  if (auth.principal.isServiceAccount) {
    return {
      ok: false,
      response: jsonError(
        403,
        'Service accounts cannot manage service accounts',
      ),
    };
  }
  return auth;
}

export async function parseAdminBody<Schema extends z.ZodTypeAny>(
  request: Request,
  schema: Schema,
): Promise<
  { ok: true; data: z.infer<Schema> } | { ok: false; response: Response }
> {
  let raw: unknown;
  try {
    const text = await request.text();
    raw = text ? JSON.parse(text) : {};
  } catch {
    return {
      ok: false,
      response: jsonError(400, 'Request body must be valid JSON'),
    };
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      response: jsonError(400, `Invalid request: ${detail}`),
    };
  }
  return { ok: true, data: result.data };
}
