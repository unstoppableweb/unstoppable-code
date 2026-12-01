import {
  isOpaqueLocalWorkspaceId,
  LOCAL_WORKSPACE_ID_ERROR,
} from './local-workspace-id';
import {
  ORG_PROJECT_ACTIVITY_KINDS,
  type ClaimOrgProjectInstanceRequest,
  type OrgProjectActivityKind,
  type OrgProjectActivityTransferRequest,
  type CompleteOrgProjectInstanceRequest,
  type PersonalActivityReturnRequest,
} from '@canopy/protocol/org-projects';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { isCanopyOrgProjectsEnabledForApiUser } from '@/lib/feature-flags/org-projects';
import { parseJsonBody } from '@/lib/teams/route-support';
import { ORG_PROJECT_SMALL_BODY_MAX_BYTES } from './route-support';
import { isUuid } from '@/lib/uuid';
import { ProjectRedirectedError, TrackedWorkspaceServiceError } from './errors';
import type { ParseResult } from './request-parsers';
import type { CatalogContext } from './tracked-workspace-service';

/**
 * Shared transport helpers for the desktop bearer routes under
 * `/api/v1/projects/*` (CAN-2944). Every route resolves the
 * API user, then requires the `canopy-shared-org-projects-enabled` flag for
 * that user; a caller outside the rollout gets the same 404 an unknown route
 * would, so the capability the desktop was not minted (`org-projects-v1`)
 * stays unobservable.
 */

export function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/**
 * Resolve the API user and, for `growth` routes (claiming a new instance),
 * require the rollout flag. Catalog reads, preferences, completion, and
 * detach are recovery: they stay reachable with the flag off so a desktop
 * can always finish or detach an existing setup (plan chapter 06).
 */
export async function requireOrgProjectsApiUser(
  request: Request,
  options: { growth: boolean } = { growth: true },
): Promise<
  { ok: true; user: CurrentCanopyApiUser } | { ok: false; response: Response }
> {
  const authResult = await getCurrentCanopyApiUser(request);
  if (!authResult.ok) {
    return {
      ok: false,
      response: jsonError(authResult.status, authResult.error),
    };
  }
  if (
    options.growth &&
    !(await isCanopyOrgProjectsEnabledForApiUser(authResult.user))
  ) {
    return { ok: false, response: jsonError(404, 'Not found') };
  }
  return { ok: true, user: authResult.user };
}

export function bearerErrorResponse(error: unknown): Response {
  if (error instanceof ProjectRedirectedError) {
    return Response.json(
      { error: error.message, code: error.code, projectId: error.projectId },
      { status: error.status },
    );
  }
  if (error instanceof TrackedWorkspaceServiceError) {
    return Response.json(
      {
        error: error.message,
        code: error.code,
        ...(error.reason === undefined ? {} : { reason: error.reason }),
      },
      { status: error.status },
    );
  }
  throw error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `?context=personal|org:<uuid>`; absent means Personal. */
export function parseContextParam(
  value: string | null,
): ParseResult<CatalogContext> {
  if (value === null || value === '') {
    return { ok: true, value: { kind: 'personal' } };
  }
  const parsed = parseWorkspaceContext(value);
  if (!parsed) {
    return {
      ok: false,
      error: 'context must be personal or org:<organization id>',
    };
  }
  return { ok: true, value: parsed };
}

export function parseDeviceIdParam(
  value: string | null | undefined,
): ParseResult<string | undefined> {
  if (value === null || value === undefined || value === '') {
    return { ok: true, value: undefined };
  }
  if (!isUuid(value)) {
    return { ok: false, error: 'deviceId must be a UUID' };
  }
  return { ok: true, value };
}

export function parseClaimRequest(
  body: unknown,
): ParseResult<ClaimOrgProjectInstanceRequest> {
  if (
    !isRecord(body) ||
    typeof body.idempotencyKey !== 'string' ||
    body.idempotencyKey.length === 0 ||
    body.idempotencyKey.length > 128
  ) {
    return { ok: false, error: 'idempotencyKey must be 1 to 128 characters' };
  }
  if (typeof body.deviceId !== 'string' || !isUuid(body.deviceId)) {
    return { ok: false, error: 'deviceId must be a UUID' };
  }
  if (
    typeof body.installationGeneration !== 'number' ||
    !Number.isSafeInteger(body.installationGeneration) ||
    body.installationGeneration < 0 ||
    body.installationGeneration > 2147483647
  ) {
    return {
      ok: false,
      error: 'installationGeneration must be a non-negative integer',
    };
  }
  if (!isOpaqueLocalWorkspaceId(body.localWorkspaceId)) {
    return { ok: false, error: LOCAL_WORKSPACE_ID_ERROR };
  }
  const value: ClaimOrgProjectInstanceRequest = {
    idempotencyKey: body.idempotencyKey,
    deviceId: body.deviceId,
    installationGeneration: body.installationGeneration,
    localWorkspaceId: body.localWorkspaceId,
  };
  if (
    body.materializationVersion !== undefined ||
    body.expectedDefinitionRevision !== undefined
  ) {
    if (
      body.materializationVersion !== 1 ||
      typeof body.expectedDefinitionRevision !== 'number' ||
      !Number.isSafeInteger(body.expectedDefinitionRevision) ||
      body.expectedDefinitionRevision < 1
    )
      return {
        ok: false,
        error: 'Invalid materialization version or definition revision',
      };
    value.materializationVersion = 1;
    value.expectedDefinitionRevision = body.expectedDefinitionRevision;
  }
  if (body.reclaim !== undefined) {
    // CAN-3129: the lapsed claim this request replaces, exactly as it was
    // returned. The service decides whether it may be replaced.
    const reclaim: unknown = body.reclaim;
    if (
      !isRecord(reclaim) ||
      typeof reclaim.instanceId !== 'string' ||
      !isUuid(reclaim.instanceId) ||
      typeof reclaim.operationId !== 'string' ||
      !isUuid(reclaim.operationId) ||
      typeof reclaim.fencingGeneration !== 'number' ||
      !Number.isSafeInteger(reclaim.fencingGeneration) ||
      reclaim.fencingGeneration < 0
    ) {
      return {
        ok: false,
        error:
          'reclaim must name an instance, operation and fencing generation',
      };
    }
    value.reclaim = {
      instanceId: reclaim.instanceId,
      operationId: reclaim.operationId,
      fencingGeneration: reclaim.fencingGeneration,
    };
  }
  return { ok: true, value };
}

function isActivityKind(value: unknown): value is OrgProjectActivityKind {
  return ORG_PROJECT_ACTIVITY_KINDS.some((kind) => kind === value);
}

export function parseActivityTransferRequest(
  body: unknown,
): ParseResult<OrgProjectActivityTransferRequest> {
  if (!isRecord(body) || !isOpaqueLocalWorkspaceId(body.localWorkspaceId)) {
    return { ok: false, error: LOCAL_WORKSPACE_ID_ERROR };
  }
  if (body.withheldKinds === undefined) {
    return { ok: true, value: { localWorkspaceId: body.localWorkspaceId } };
  }
  // A repair move (CAN-3517) names the kinds the member does not share.
  const withheld: unknown = body.withheldKinds;
  if (
    !Array.isArray(withheld) ||
    withheld.length > ORG_PROJECT_ACTIVITY_KINDS.length ||
    !withheld.every(isActivityKind)
  ) {
    return {
      ok: false,
      error: `withheldKinds must list only ${ORG_PROJECT_ACTIVITY_KINDS.join(', ')}`,
    };
  }
  return {
    ok: true,
    value: {
      localWorkspaceId: body.localWorkspaceId,
      withheldKinds: [...new Set(withheld)],
    },
  };
}

export function parsePersonalActivityReturnRequest(
  body: unknown,
): ParseResult<PersonalActivityReturnRequest> {
  if (!isRecord(body) || !isOpaqueLocalWorkspaceId(body.localWorkspaceId)) {
    return { ok: false, error: LOCAL_WORKSPACE_ID_ERROR };
  }
  return { ok: true, value: { localWorkspaceId: body.localWorkspaceId } };
}

export function parseCompleteRequest(
  body: unknown,
): ParseResult<CompleteOrgProjectInstanceRequest> {
  if (
    !isRecord(body) ||
    typeof body.operationId !== 'string' ||
    !isUuid(body.operationId)
  ) {
    return { ok: false, error: 'operationId must be a UUID' };
  }
  if (
    typeof body.fencingGeneration !== 'number' ||
    !Number.isInteger(body.fencingGeneration) ||
    body.fencingGeneration < 0
  ) {
    return {
      ok: false,
      error: 'fencingGeneration must be a non-negative integer',
    };
  }
  if (body.outcome !== 'ready' && body.outcome !== 'failed') {
    return { ok: false, error: 'outcome must be ready or failed' };
  }
  const value: CompleteOrgProjectInstanceRequest = {
    operationId: body.operationId,
    fencingGeneration: body.fencingGeneration,
    outcome: body.outcome,
  };
  if (body.expectedDefinitionRevision !== undefined) {
    if (
      typeof body.expectedDefinitionRevision !== 'number' ||
      !Number.isSafeInteger(body.expectedDefinitionRevision) ||
      body.expectedDefinitionRevision < 1
    )
      return { ok: false, error: 'Invalid definition revision' };
    value.expectedDefinitionRevision = body.expectedDefinitionRevision;
  }
  if (body.errorCode !== undefined) {
    if (typeof body.errorCode !== 'string' || body.errorCode.length > 64) {
      return { ok: false, error: 'errorCode must be at most 64 characters' };
    }
    value.errorCode = body.errorCode;
  }
  return { ok: true, value };
}

export interface ListQuery {
  cursor?: string;
  limit?: number;
}

/** Parse `?cursor=&limit=`; an invalid limit is a 400. */
export function parseListQuery(
  searchParams: URLSearchParams,
): ParseResult<ListQuery> {
  const value: ListQuery = {};
  const cursor = searchParams.get('cursor');
  if (cursor) {
    value.cursor = cursor;
  }
  const limit = searchParams.get('limit');
  if (limit !== null && limit !== '') {
    if (!/^\d+$/.test(limit)) {
      return { ok: false, error: 'limit must be a positive integer' };
    }
    value.limit = Number.parseInt(limit, 10);
  }
  return { ok: true, value };
}

export async function readJsonBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  // Claim, completion, and preference DTOs all fit the small mutation limit.
  const parsed = await parseJsonBody(request, {
    maxBytes: ORG_PROJECT_SMALL_BODY_MAX_BYTES,
  });
  return parsed.ok ? { ok: true, value: parsed.body } : parsed;
}
