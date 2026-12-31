import {
  CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
  CoreWorkspaceCreateResultSchema,
  type CoreWorkspaceCreateResult,
} from '@canopy/protocol/canopy-core';
import type { CloudRepositoryCreateRequest } from '@/lib/cloud/cloud-repository-contracts';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { keyedParams, webCoreRequest } from './web-core-requests';

export function servesWorkspaceCreate(
  connection: WebCoreConnection | null,
): connection is WebCoreConnection {
  return (
    connection !== null &&
    (connection.schemaRevision?.('core.workspace.create') ?? 1) >=
      CORE_WORKSPACE_CREATE_SCHEMA_REVISION
  );
}

async function create(
  connection: WebCoreConnection,
  params: Record<string, unknown>,
): Promise<CoreWorkspaceCreateResult> {
  return CoreWorkspaceCreateResultSchema.parse(
    await webCoreRequest(
      connection,
      'core.workspace.create',
      keyedParams({
        ...params,
        temporary: false,
        revision: CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
      }),
    ),
  );
}

export interface CloudCoworkCreateRequest {
  readonly name: string;
  readonly externalId: string | null;
  readonly firstWorkspaceOnly: boolean;
  readonly blueprint: {
    readonly blueprintExternalId: string;
    readonly blueprintContentHash: string;
    readonly blueprintSeed: 'curated' | 'shared';
  } | null;
  readonly ownerOrganizationId: string | null;
}

export async function createCoworkWorkspaceOverWebCore(
  connection: WebCoreConnection,
  request: CloudCoworkCreateRequest,
): Promise<{ readonly workspaceId: string | null }> {
  const result = await create(connection, {
    name: request.name,
    source: { kind: 'empty', workspaceKind: 'cowork' },
    ...(request.externalId === null ? {} : { workspaceId: request.externalId }),
    ...(request.firstWorkspaceOnly ? { firstWorkspaceOnly: true } : {}),
    ...request.blueprint,
    ...(request.ownerOrganizationId === null
      ? {}
      : { ownerOrganizationId: request.ownerOrganizationId }),
  });
  return { workspaceId: result.workspace?.workspaceId ?? null };
}

export async function createRepositoryWorkspaceOverWebCore(
  connection: WebCoreConnection,
  request: CloudRepositoryCreateRequest,
): Promise<string | undefined> {
  const { repository } = request;
  if (repository.source !== 'github-url') return undefined;
  const result = await create(connection, {
    name: request.name,
    source: {
      kind: 'remote_repositories',
      workspaceKind: 'single_repo',
      repositories: [{ remoteUrl: repository.url, defaultBranch: null }],
    },
    workspaceId: request.externalId,
    ...(request.ownerOrganizationId === null
      ? {}
      : { ownerOrganizationId: request.ownerOrganizationId }),
  });
  return result.workspace?.workspaceId ?? request.externalId;
}
