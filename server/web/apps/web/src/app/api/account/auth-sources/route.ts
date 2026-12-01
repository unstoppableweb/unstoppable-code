import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/app/api/account/api-keys/_lib';
import { listAuthSourcesForUser } from '@/lib/account/auth-source-service';
import { isEmailPasswordAuthEnabledForBrowserUser } from '@/lib/feature-flags/email-password-auth';

export const GET = accountRoute(
  'auth-sources',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);

    if (!authResult.ok) {
      return authResult.response;
    }

    return Response.json(
      await listAuthSourcesForUser(authResult.user, {
        emailPasswordAuthEnabled:
          await isEmailPasswordAuthEnabledForBrowserUser(authResult.user),
      }),
    );
  },
);
