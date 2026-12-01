import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { readJsonObjectBody } from '@/lib/cloud/request-body';
import { jsonError } from '@/lib/session-user';
import { isUuid } from '@/lib/uuid';
import {
  addPluginMarketplace,
  PluginMarketplaceServiceError,
} from './marketplace-service';
import {
  MarketplaceSourceSpecError,
  parseMarketplaceSourceSpec,
} from './source-spec';
import type {
  MarketplaceSyncRequest,
  MarketplaceSyncResult,
} from './sync-service';

export function marketplaceErrorResponse(error: unknown): Response | null {
  if (!(error instanceof PluginMarketplaceServiceError)) return null;
  // syncGeneration keeps the client's staged-cleanup ownership token current
  // even when the sync failed without a result envelope (a failed sync still
  // claims a fresh generation first).
  return error.syncGeneration === undefined
    ? jsonError(error.status, error.message)
    : Response.json(
        { error: error.message, syncGeneration: error.syncGeneration },
        { status: error.status },
      );
}

/**
 * The account a desktop key (`/api/v1`) acts for, under the same rollout
 * flag as the `/api/cloud` routes and refusing a guest, as they do.
 */
export async function resolveV1MarketplaceUser(
  request: Request,
): Promise<CurrentCanopyApiUser | Response> {
  if (!(await isCloudPluginMarketplacesEnabled())) {
    return jsonError(404, 'not found');
  }
  const auth = await getCurrentCanopyApiUser(request);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  if (auth.user.isAnonymous) return jsonError(401, 'unauthorized');
  return auth.user;
}

/** POST of a marketplace source: `{ source }`, answered 201 with the result. */
export async function addMarketplaceResponse(
  user: CurrentCanopyApiUser,
  request: Request,
): Promise<Response> {
  const parsed = await readJsonObjectBody(request);
  if (!parsed.ok) return parsed.response;
  if (typeof parsed.body.source !== 'string') {
    return jsonError(400, 'source is required');
  }
  try {
    const result = await addPluginMarketplace(
      user,
      parseMarketplaceSourceSpec(parsed.body.source),
    );
    return Response.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof MarketplaceSourceSpecError) {
      return jsonError(400, error.message);
    }
    const response = marketplaceErrorResponse(error);
    if (response !== null) return response;
    throw error;
  }
}

/** POST of a sync: `{ confirm?, expectedRevision? }`, run through `sync`. */
export async function syncMarketplaceResponse(
  id: string,
  request: Request,
  sync: (
    externalId: string,
    request: MarketplaceSyncRequest,
  ) => Promise<MarketplaceSyncResult>,
): Promise<Response> {
  if (!isUuid(id)) return jsonError(404, 'Plugin marketplace not found');
  const parsed = await readJsonObjectBody(request);
  if (!parsed.ok) return parsed.response;
  if (
    parsed.body.confirm !== undefined &&
    typeof parsed.body.confirm !== 'boolean'
  ) {
    return jsonError(400, 'confirm must be a boolean');
  }
  if (
    parsed.body.expectedRevision !== undefined &&
    (typeof parsed.body.expectedRevision !== 'string' ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parsed.body.expectedRevision))
  ) {
    return jsonError(400, 'expectedRevision must be a pinned revision');
  }
  if (
    parsed.body.confirm === true &&
    parsed.body.expectedRevision === undefined
  ) {
    return jsonError(400, 'expectedRevision is required when confirm is true');
  }
  try {
    const result = await sync(id, {
      confirm: parsed.body.confirm === true,
      ...(typeof parsed.body.expectedRevision === 'string'
        ? { expectedRevision: parsed.body.expectedRevision }
        : {}),
    });
    return Response.json(
      { sync: result },
      { status: result.status === 'revision-mismatch' ? 409 : 200 },
    );
  } catch (error) {
    const response = marketplaceErrorResponse(error);
    if (response !== null) return response;
    throw error;
  }
}
