import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireAdminApi } from '@/lib/admin/route-support';

/** ADMIN guard adapter for administrative shared-resource routes. */
export async function requireAdminResourceApiUser(
  request: Request,
  options?: Parameters<typeof requireAdminApi>[1],
): Promise<CurrentCanopyApiUser | Response> {
  const auth = await requireAdminApi(request, options);
  return auth.ok ? auth.principal.resourceUser : auth.response;
}
