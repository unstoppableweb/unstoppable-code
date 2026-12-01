import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireAdminApi } from '@/lib/admin/route-support';

/** ADMIN guard adapter for administrative shared-resource routes. */
export async function requireAdminResourceApiUser(
  request: Request,
): Promise<CurrentCanopyApiUser | Response> {
  const auth = await requireAdminApi(request);
  return auth.ok ? auth.principal.resourceUser : auth.response;
}
