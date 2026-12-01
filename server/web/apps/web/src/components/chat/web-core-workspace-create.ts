// ---------------------------------------------------------------------------
// Project create over the web core (CAN-6093).
//
// With `canopy-web-core-client` on and a connection that advertises
// `core.workspace.create` revision 2, the Cowork, template and repository
// creates go as `core.workspace.create` under the caller's project id claim
// (REST's `externalId`), so a retry under any key answers the same project.
// Without revision 2 the whole create stays on REST: a create without the
// claim could make a second project on a retry.
// ---------------------------------------------------------------------------

import {
  CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
  CoreWorkspaceCreateResultSchema,
  type CoreWorkspaceCreateResult,
} from '@canopy/protocol/canopy-core';
import type { CloudRepositoryCreateRequest } from '@/lib/cloud/cloud-repository-contracts';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { keyedParams, webCoreRequest } from './web-core-requests';

/** Whether `connection` serves the create with its project id claim. */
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

/** The REST Cowork create's body, as the hook builds it. */
export interface CloudCoworkCreateRequest {
  readonly name: string;
  /** The claim; null only for the first-project create, idempotent per account. */
  readonly externalId: string | null;
  readonly firstWorkspaceOnly: boolean;
  readonly blueprint: {
    readonly blueprintExternalId: string;
    readonly blueprintContentHash: string;
    readonly blueprintSeed: 'curated' | 'shared';
  } | null;
  readonly ownerOrganizationId: string | null;
}

/**
 * The Cowork or template create. Answers the project's id, or null when the
 * first-project create declined (the account has had its first project).
 */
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

/**
 * The repository create, under the request's persisted claim, answering the
 * project's id; undefined, with nothing sent, for a source the web core does
 * not take (the GitHub picker and Create new stay on REST).
 */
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
