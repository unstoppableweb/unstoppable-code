import { v1Route } from '@/lib/observability/api-route';
import { requireBrandForRoute } from '@/lib/brand';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { revokeCurrentOAuthDesktopApiKey } from '@/lib/desktop-oauth-service';

export const DELETE = v1Route(
  '[brandNamespace]/desktop-auth/current-key',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);
    if (!authResult.ok) {
      return Response.json(
        { error: authResult.error },
        { status: authResult.status },
      );
    }

    if (authResult.user.apiKeySource !== 'OAUTH_DESKTOP') {
      return Response.json(
        { error: 'Only OAuth-created desktop keys can be revoked by desktop.' },
        { status: 403 },
      );
    }

    await revokeCurrentOAuthDesktopApiKey({
      apiKeyId: authResult.user.apiKeyId,
      userId: authResult.user.id,
    });

    return new Response(null, { status: 204 });
  },
);
