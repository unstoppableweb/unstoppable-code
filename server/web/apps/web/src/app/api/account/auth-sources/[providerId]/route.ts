import { accountRoute } from '@/lib/observability/api-route';
import { LAST_AUTH_SOURCE_ERROR } from '@/lib/account-api-contracts';
import { removeAuthSourceForUser } from '@/lib/account/auth-source-service';
import { isEmailPasswordAuthEnabledForBrowserUser } from '@/lib/feature-flags/email-password-auth';
import {
  getCurrentSessionUser,
  jsonError,
} from '@/app/api/account/api-keys/_lib';

async function readAccountId(request: Request): Promise<string | null> {
  try {
    const body: unknown = await request.json();
    if (typeof body !== 'object' || body === null || !('accountId' in body)) {
      return null;
    }

    return typeof body.accountId === 'string' ? body.accountId : null;
  } catch {
    return null;
  }
}

export const DELETE = accountRoute(
  'auth-sources/[providerId]',
  async (
    request: Request,
    { params }: { params: Promise<{ providerId: string }> },
  ): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);

    if (!authResult.ok) {
      return authResult.response;
    }

    const { providerId } = await params;
    const result = await removeAuthSourceForUser({
      userId: authResult.user.id,
      providerId,
      accountId: await readAccountId(request),
      // The same helper as the GET route, so `canUnlink` and this answer agree.
      emailPasswordAuthEnabled: await isEmailPasswordAuthEnabledForBrowserUser(
        authResult.user,
      ),
    });

    if (result.status === 'last-source') {
      return jsonError(400, LAST_AUTH_SOURCE_ERROR);
    }

    if (result.status === 'not-found') {
      return jsonError(404, 'Authentication source not found');
    }

    return new Response(null, { status: 204 });
  },
);
