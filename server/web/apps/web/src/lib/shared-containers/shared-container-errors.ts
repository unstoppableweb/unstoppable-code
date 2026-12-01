import { SharedResourceAuthError } from '@/lib/shared-resources/shared-resource-auth';
import { TeamServiceError } from '@/lib/teams/team-service';
import { isUuid } from '@/lib/uuid';
import {
  DEFAULT_SHARED_CONTAINER_LIST_LIMIT,
  MAX_SHARED_CONTAINER_LIST_LIMIT,
  MAX_SHARED_CONTAINER_MEMBER_SEARCH_LIMIT,
  MAX_SHARED_CONTAINER_MEMBER_SEARCH_QUERY_LENGTH,
  isSharedContainerCreateRequest,
  SHARED_CONTAINER_LINK_AUDIENCES,
  isSharedContainerStageRevisionRequest,
  type SharedContainerErrorCode,
  type SharedContainerCreateRequest,
  type CreateSharedContainerLinkRequest,
  type SharedContainerCommitRevisionRequest,
  type SharedContainerDownloadUrlsRequest,
  type SharedContainerLinkAudience,
  type SharedContainerStageRevisionRequest,
} from '@canopy/protocol/shared-containers';
import { SharedContainerParseError } from './shared-container-parse-error';

export { SharedContainerParseError } from './shared-container-parse-error';

export class SharedContainerServiceError extends Error {
  public readonly code?: SharedContainerErrorCode;

  constructor(
    public readonly status: number,
    message: string,
    codeOrOptions?: SharedContainerErrorCode | ErrorOptions,
  ) {
    super(
      message,
      typeof codeOrOptions === 'string' ? undefined : codeOrOptions,
    );
    this.name = 'SharedContainerServiceError';
    this.code = typeof codeOrOptions === 'string' ? codeOrOptions : undefined;
  }
}

export function serializeSharedContainerError(error: unknown): Response | null {
  if (error instanceof SharedContainerParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (
    error instanceof SharedContainerServiceError ||
    error instanceof SharedResourceAuthError ||
    error instanceof TeamServiceError
  ) {
    return Response.json(
      {
        error: error.message,
        ...(error instanceof SharedContainerServiceError && error.code
          ? { code: error.code }
          : {}),
      },
      { status: error.status },
    );
  }
  return null;
}

export function requireOrganizationId(request: Request): string {
  const value = new URL(request.url).searchParams.get('organizationId')?.trim();
  if (!value) throw new SharedContainerParseError('organizationId is required');
  return value;
}

export function optionalOrganizationId(request: Request): string | undefined {
  return (
    new URL(request.url).searchParams.get('organizationId')?.trim() || undefined
  );
}

export function parseOwnerDepartureOrganizationId(
  request: Request,
): string | undefined {
  const value = new URL(request.url).searchParams.get('organizationId')?.trim();
  if (value !== undefined && !isUuid(value)) {
    throw new SharedContainerParseError('organizationId must be a UUID');
  }
  return value;
}

export function parseMemberSearch(request: Request): {
  organizationId: string;
  query: string;
  limit: number;
  teamId?: string;
} {
  const url = new URL(request.url);
  const organizationId = requireOrganizationId(request);
  const teamId = url.searchParams.get('teamId')?.trim() || undefined;
  if (teamId && !isUuid(teamId)) {
    throw new SharedContainerParseError('teamId must be a UUID');
  }
  const query = (url.searchParams.get('q') ?? '').trim();
  if (query.length > MAX_SHARED_CONTAINER_MEMBER_SEARCH_QUERY_LENGTH) {
    throw new SharedContainerParseError('q is too long');
  }
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? 20 : Number(rawLimit);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_SHARED_CONTAINER_MEMBER_SEARCH_LIMIT
  ) {
    throw new SharedContainerParseError(
      `limit must be between 1 and ${MAX_SHARED_CONTAINER_MEMBER_SEARCH_LIMIT}`,
    );
  }
  return { organizationId, query, limit, ...(teamId ? { teamId } : {}) };
}

export function parseSharedContainerList(request: Request): {
  organizationId?: string;
  limit: number;
  cursor?: string;
} {
  const url = new URL(request.url);
  const organizationId = optionalOrganizationId(request);
  const rawLimit = url.searchParams.get('limit');
  const limit =
    rawLimit === null ? DEFAULT_SHARED_CONTAINER_LIST_LIMIT : Number(rawLimit);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_SHARED_CONTAINER_LIST_LIMIT
  ) {
    throw new SharedContainerParseError(
      `limit must be between 1 and ${MAX_SHARED_CONTAINER_LIST_LIMIT}`,
    );
  }
  const cursor = url.searchParams.get('cursor')?.trim() || undefined;
  return {
    ...(organizationId ? { organizationId } : {}),
    limit,
    ...(cursor ? { cursor } : {}),
  };
}

export function parseSharedContainerOwnerList(request: Request): {
  organizationId?: string;
  limit: number;
  cursor?: string;
  worktreeId?: string;
} {
  const page = parseSharedContainerList(request);
  const worktreeId =
    new URL(request.url).searchParams.get('worktreeId')?.trim() || undefined;
  if (worktreeId && !isUuid(worktreeId)) {
    throw new SharedContainerParseError('worktreeId must be a UUID');
  }
  return { ...page, ...(worktreeId ? { worktreeId } : {}) };
}

export function parseCreateRequest(
  body: unknown,
): SharedContainerCreateRequest {
  if (!isSharedContainerCreateRequest(body)) {
    throw new SharedContainerParseError('Invalid shared-container request');
  }
  const legacyRecipientUserId = body.recipientUserId;
  const recipient = body.recipient;
  if (
    (body.organizationId !== undefined && !isUuid(body.organizationId)) ||
    (body.worktreeId !== undefined && !isUuid(body.worktreeId)) ||
    (body.cloudChatId !== undefined && !isUuid(body.cloudChatId)) ||
    (legacyRecipientUserId !== undefined && !isUuid(legacyRecipientUserId)) ||
    (recipient?.kind === 'member' && !isUuid(recipient.userId))
  ) {
    throw new SharedContainerParseError('Invalid shared-container request');
  }
  return legacyRecipientUserId !== undefined
    ? {
        ...(body.organizationId ? { organizationId: body.organizationId } : {}),
        ...(body.worktreeId ? { worktreeId: body.worktreeId } : {}),
        ...(body.cloudChatId ? { cloudChatId: body.cloudChatId } : {}),
        recipient: { kind: 'member', userId: legacyRecipientUserId },
        capabilities: body.capabilities,
      }
    : body;
}

export function parseSharedContainerLinkAudience(
  body: unknown,
): SharedContainerLinkAudience {
  if (
    !isRecord(body) ||
    Object.keys(body).length !== 1 ||
    typeof body.audience !== 'string'
  ) {
    throw new SharedContainerParseError(
      'Invalid shared-container link request',
    );
  }
  const audience = SHARED_CONTAINER_LINK_AUDIENCES.find(
    (candidate) => candidate === body.audience,
  );
  if (audience === undefined) {
    throw new SharedContainerParseError(
      'Invalid shared-container link request',
    );
  }
  return audience;
}

export function parseCreateSharedContainerLinkRequest(
  body: unknown,
): CreateSharedContainerLinkRequest {
  if (
    !isRecord(body) ||
    Object.keys(body).some(
      (key) => !['worktreeId', 'organizationId', 'audience'].includes(key),
    ) ||
    typeof body.worktreeId !== 'string' ||
    (body.organizationId !== undefined &&
      typeof body.organizationId !== 'string')
  ) {
    throw new SharedContainerParseError(
      'Invalid shared-container link creation request',
    );
  }
  return {
    worktreeId: body.worktreeId,
    ...(body.organizationId !== undefined
      ? { organizationId: body.organizationId }
      : {}),
    audience: parseSharedContainerLinkAudience({ audience: body.audience }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseStageRevisionRequest(
  body: unknown,
): SharedContainerStageRevisionRequest {
  // The shared protocol guard owns the structural shape so publishers and this
  // route cannot drift; per-field value rules stay in the service as 422s.
  if (!isSharedContainerStageRevisionRequest(body)) {
    throw new SharedContainerParseError('Invalid revision stage request');
  }
  return body;
}

export function parseCommitRevisionRequest(
  body: unknown,
): SharedContainerCommitRevisionRequest {
  if (
    !isRecord(body) ||
    Object.keys(body).length !== 1 ||
    typeof body.stagingSessionId !== 'string'
  ) {
    throw new SharedContainerParseError('Invalid revision commit request');
  }
  return { stagingSessionId: body.stagingSessionId };
}

export function parseDownloadUrlsRequest(
  body: unknown,
): SharedContainerDownloadUrlsRequest {
  if (
    !isRecord(body) ||
    !Array.isArray(body.artifactIds) ||
    !body.artifactIds.every((value) => typeof value === 'string')
  ) {
    throw new SharedContainerParseError('Invalid artifact download request');
  }
  return { artifactIds: body.artifactIds };
}
