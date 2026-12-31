import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { serializeSharedContainerError } from './shared-container-errors';

export async function authenticateSharedContainerV1(
  request: Request,
): Promise<CurrentCanopyApiUser | Response> {
  const auth = await getCurrentCanopyApiUser(request);
  return auth.ok ? auth.user : jsonError(auth.status, auth.error);
}

export async function authenticateSharedContainerAccount(
  request: Request,
  options?: { disableCookieCache?: boolean },
): Promise<CurrentCanopyApiUser | Response> {
  const session = options
    ? await getCurrentSessionUser(request, options)
    : await getCurrentSessionUser(request);
  if (!session.ok) return session.response;
  const user = options
    ? await getCanopyApiUserForWebSession(request, options)
    : await getCanopyApiUserForWebSession(request);
  if (!user) return jsonError(401, 'Unauthorized');
  return user;
}

export async function authenticateSharedContainerList(
  request: Request,
): Promise<CurrentCanopyApiUser | Response> {
  const session = await getCurrentSessionUser(request);
  if (!session.ok) return session.response;
  const user = await getCanopyApiUserForWebSession(request, {
    sessionUser: session.user,
  });
  return user ?? jsonError(401, 'Unauthorized');
}

export function sharedContainerErrorResponse(error: unknown): Response {
  const response = serializeSharedContainerError(error);
  if (response) return response;
  throw error;
}
