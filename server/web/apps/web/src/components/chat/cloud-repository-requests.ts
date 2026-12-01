// ---------------------------------------------------------------------------
// The browser's three repository-project requests (REG-3021): create, read
// the stored repository, and Retry setup. Each is sent exactly once per call;
// nothing here retries, waits or polls. The callers decide, and every retry
// of a create or of setup is something the user asked for.
//
// A non-2xx answer throws `CloudRequestError` (fixed copy, allowlisted
// details, `retryable`, `Retry-After`). A 2xx whose repository does not pass
// the contract guard is reported as unreadable rather than trusted.
// ---------------------------------------------------------------------------

import { fetchBackendUrl } from '@/lib/backend-api/base';
import {
  isCloudWorkspaceRepositoryDto,
  type CloudRepositoryCreateRequest,
  type CloudWorkspaceRepositoryDto,
} from '@/lib/cloud/cloud-repository-contracts';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import {
  cloudRequestErrorFromResponse,
  readRetryAfterSeconds,
} from './cloud-request-error';
import { retryRepositoryOverWebCore } from './web-core-requests';
import {
  createRepositoryWorkspaceOverWebCore,
  servesWorkspaceCreate,
} from './web-core-workspace-create';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function sendJson(
  path: string,
  init: RequestInit,
): Promise<{
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly body: unknown;
}> {
  const response = await fetchBackendUrl(path, { cache: 'no-store', ...init });
  if (!response.ok) throw await cloudRequestErrorFromResponse(response);
  const body: unknown = await response.json();
  return {
    status: response.status,
    retryAfterSeconds: readRetryAfterSeconds(response.headers),
    body,
  };
}

function repositoryOf(body: unknown): CloudWorkspaceRepositoryDto | null {
  if (!isRecord(body)) return null;
  const { repository } = body;
  return isCloudWorkspaceRepositoryDto(repository) ? repository : null;
}

export interface CloudRepositoryCreateAnswer {
  /** The listing row the route returned; the hook reads it like any row. */
  readonly workspace: unknown;
  /** Null when the answer's repository failed the contract guard. */
  readonly repository: CloudWorkspaceRepositoryDto | null;
  /** `Retry-After` of a 202 (setup still running). */
  readonly retryAfterSeconds: number | null;
}

/**
 * POST /api/cloud/workspaces with a repository source, or `core.workspace.create`
 * under the request's claim where the connection serves revision 2 (CAN-6093).
 * Over the web core the answer names no listing row, and its setup is read
 * back from GET .../repository, the read the setup follow already makes.
 */
export async function requestCloudRepositoryCreate(
  request: CloudRepositoryCreateRequest,
  signal?: AbortSignal,
  webCore: WebCoreConnection | null = null,
): Promise<CloudRepositoryCreateAnswer> {
  const workspaceId = servesWorkspaceCreate(webCore)
    ? await createRepositoryWorkspaceOverWebCore(webCore, request)
    : undefined;
  if (workspaceId !== undefined) {
    const setup = await fetchCloudWorkspaceRepository(
      workspaceId,
      signal,
    ).catch(() => null);
    return {
      workspace: null,
      repository: setup?.repository ?? null,
      retryAfterSeconds: setup?.retryAfterSeconds ?? null,
    };
  }
  const { body, retryAfterSeconds } = await sendJson('/cloud/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      externalId: request.externalId,
      name: request.name,
      repository: request.repository,
      ownerOrganizationId: request.ownerOrganizationId,
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  return {
    workspace: isRecord(body) ? body.workspace : null,
    repository: repositoryOf(body),
    retryAfterSeconds,
  };
}

/** Thrown when a 2xx carried no repository the contract accepts. */
export class CloudRepositoryUnreadableError extends Error {
  constructor() {
    super("Couldn't read this project's setup. Check again.");
    this.name = 'CloudRepositoryUnreadableError';
  }
}

export interface CloudRepositorySetupAnswer {
  readonly repository: CloudWorkspaceRepositoryDto;
  /** `Retry-After` of a 202 (setup still running), else null. */
  readonly retryAfterSeconds: number | null;
}

function workspacePath(workspaceId: string, suffix: string): string {
  return `/cloud/workspaces/${encodeURIComponent(workspaceId)}${suffix}`;
}

/** GET /api/cloud/workspaces/[id]/repository: the stored state, no GitHub call. */
export async function fetchCloudWorkspaceRepository(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<CloudRepositorySetupAnswer> {
  const { body, retryAfterSeconds } = await sendJson(
    workspacePath(workspaceId, '/repository'),
    { method: 'GET', ...(signal === undefined ? {} : { signal }) },
  );
  const repository = repositoryOf(body);
  if (repository === null) throw new CloudRepositoryUnreadableError();
  return { repository, retryAfterSeconds };
}

/**
 * POST /api/cloud/workspaces/[id]/repository/retry. All scope comes from the
 * stored request, so the body is empty; it never re-sends a Create new.
 */
export async function requestCloudRepositoryRetry(
  workspaceId: string,
  signal?: AbortSignal,
  webCore: WebCoreConnection | null = null,
): Promise<CloudRepositorySetupAnswer> {
  // With a connection, core.workspace.repository.retry (CAN-6110).
  const { body, retryAfterSeconds } =
    webCore === null
      ? await sendJson(workspacePath(workspaceId, '/repository/retry'), {
          method: 'POST',
          ...(signal === undefined ? {} : { signal }),
        })
      : await retryRepositoryOverWebCore(webCore, workspaceId);
  const repository = repositoryOf(body);
  if (repository === null) throw new CloudRepositoryUnreadableError();
  return { repository, retryAfterSeconds };
}
