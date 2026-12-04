import { DesktopKeyRevokeRequestSchema } from '@canopy/protocol/device-relay';
import { v1Route } from '@/lib/observability/api-route';
import { requireBrandForRoute } from '@/lib/brand';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { revokeCurrentOAuthDesktopApiKey } from '@/lib/desktop-oauth-key-revoke';
import {
  RequestBodyTooLargeError,
  readBoundedRequestText,
} from '@/lib/read-bounded-request-text';

const MAX_REQUEST_BYTES = 1024;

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

    // Optional: the computer's relay device, revoked with the key (CAN-7468).
    let relayDeviceId: string | undefined;
    try {
      const text = await readBoundedRequestText(request, MAX_REQUEST_BYTES);
      if (text.trim() !== '') {
        const parsed = DesktopKeyRevokeRequestSchema.safeParse(
          JSON.parse(text),
        );
        if (!parsed.success)
          return Response.json(
            { error: 'Invalid key revoke request.' },
            { status: 400 },
          );
        relayDeviceId = parsed.data.relayDeviceId;
      }
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError)
        return Response.json({ error: error.message }, { status: 413 });
      if (error instanceof SyntaxError)
        return Response.json(
          { error: 'Request body must be valid JSON.' },
          { status: 400 },
        );
      throw error;
    }

    await revokeCurrentOAuthDesktopApiKey({
      apiKeyId: authResult.user.apiKeyId,
      userId: authResult.user.id,
      ...(relayDeviceId === undefined ? {} : { relayDeviceId }),
    });

    return new Response(null, { status: 204 });
  },
);
