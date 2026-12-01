import {
  CoreIntegrationProviderKeyClearParamsSchema,
  CoreIntegrationProviderKeySetParamsSchema,
} from '@canopy/protocol/canopy-core';
import { v1Route } from '@/lib/observability/api-route';
import {
  ProviderKeyError,
  readProviderKeyStatuses,
  removeProviderKey,
  saveProviderKey,
} from '@/lib/model-provider-keys/provider-key-service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';

/**
 * Compatibility route for `account.settings.model-providers.*`: the same
 * service as `core.integration.providerKey.*`. Authenticates, validates and
 * calls it; nothing else. The PUT body holds a secret and is never logged;
 * responses carry status only and are never cached.
 */
export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'private, no-store' };

function errorResponse(error: unknown): Response {
  if (!(error instanceof ProviderKeyError))
    return jsonError(503, "Your key can't be saved right now. Try again.");
  return Response.json(
    {
      error: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.retryAfterSeconds !== null
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    },
    {
      status: error.status,
      headers: {
        ...NO_STORE,
        ...(error.retryAfterSeconds !== null
          ? { 'retry-after': String(error.retryAfterSeconds) }
          : {}),
      },
    },
  );
}

export const GET = v1Route(
  'settings/model-providers',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    try {
      return Response.json(
        { keys: await readProviderKeyStatuses(auth.user.id) },
        { headers: NO_STORE },
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const PUT = v1Route(
  'settings/model-providers',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const body = await parseJsonBody(request, { maxBytes: 16 * 1024 });
    if (!body.ok) return body.response;
    const input = CoreIntegrationProviderKeySetParamsSchema.safeParse(
      body.body,
    );
    if (!input.success) return jsonError(400, 'Enter an API key.');
    try {
      return Response.json(
        {
          key: await saveProviderKey({
            userId: auth.user.id,
            provider: input.data.provider,
            apiKey: input.data.apiKey,
            ...(input.data.expectedRevision !== undefined
              ? { expectedRevision: input.data.expectedRevision }
              : {}),
          }),
        },
        { headers: NO_STORE },
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);

export const DELETE = v1Route(
  'settings/model-providers',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const query = new URL(request.url).searchParams;
    const revision = query.get('expectedRevision');
    const input = CoreIntegrationProviderKeyClearParamsSchema.safeParse({
      provider: query.get('provider'),
      ...(revision !== null && /^\d+$/.test(revision)
        ? { expectedRevision: Number(revision) }
        : {}),
    });
    if (!input.success || (revision !== null && !/^\d+$/.test(revision)))
      return jsonError(400, 'Choose a provider.');
    try {
      return Response.json(
        {
          key: await removeProviderKey({
            userId: auth.user.id,
            provider: input.data.provider,
            ...(input.data.expectedRevision !== undefined
              ? { expectedRevision: input.data.expectedRevision }
              : {}),
          }),
        },
        { headers: NO_STORE },
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
);
