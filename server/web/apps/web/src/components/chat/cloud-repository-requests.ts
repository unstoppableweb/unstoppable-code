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
  readonly workspace: unknown;
  readonly repository: CloudWorkspaceRepositoryDto | null;
  readonly retryAfterSeconds: number | null;
}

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

export class CloudRepositoryUnreadableError extends Error {
  constructor() {
    super("Couldn't read this project's setup. Check again.");
    this.name = 'CloudRepositoryUnreadableError';
  }
}

export interface CloudRepositorySetupAnswer {
  readonly repository: CloudWorkspaceRepositoryDto;
  readonly retryAfterSeconds: number | null;
}

function workspacePath(workspaceId: string, suffix: string): string {
  return `/cloud/workspaces/${encodeURIComponent(workspaceId)}${suffix}`;
}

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

export async function requestCloudRepositoryRetry(
  workspaceId: string,
  signal?: AbortSignal,
  webCore: WebCoreConnection | null = null,
): Promise<CloudRepositorySetupAnswer> {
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
