import type {
  PipelinePackageRef,
  PublicWorkspaceTemplateShareSnapshot,
  SharedWorkspaceTemplateDocument,
  WorkspaceTemplateShareAudience,
  ListWorkspaceTemplateSharesResponse,
  ListWorkspaceTemplateSharesRequest,
} from '@canopy/protocol';
import type { ChatProjectTemplateShareInfo } from '@canopy/desktop-shared/types';
import {
  requestCanopyCloudJson,
  requestCanopyCloudBinary,
  requestCanopyCloudPublicBinary,
  requestCanopyCloudPublicJson,
} from './client';
import { CanopyCloudClientError } from './client';
import {
  createTemplateShareInDaemon,
  getTemplateShareSnapshotInDaemon,
  republishTemplateShareInDaemon,
  revokeTemplateShareInDaemon,
} from '../lib/daemon-cowork-chat-project-route';
import { listSharedTemplatesInDaemon } from '../lib/daemon-blueprint-catalog-route';
import {
  withPackageVersionNegotiation,
  type PipelinePackageDownload,
} from '../pipelines/canopy-server-client';

const PUBLIC_PACKAGE_PREFIX = '/api/v1/public-shares/blueprints';
const SCOPED_PACKAGE_PREFIX = '/api/v1/workspace-template-shares';

function isNotFound(error: unknown): boolean {
  return (
    error instanceof CanopyCloudClientError &&
    error.code === 'http-error' &&
    error.status === 404
  );
}

export async function createWorkspaceTemplateShare(
  document: SharedWorkspaceTemplateDocument,
  clientPublicationKey: string,
  packageInput: {
    audience?: WorkspaceTemplateShareAudience;
    teamId?: string;
    organizationId?: string;
    capabilityPackage?: PipelinePackageRef | null;
    committedPackageUploadId?: string;
  } = {},
): Promise<Omit<ChatProjectTemplateShareInfo, 'upToDate'>> {
  return createTemplateShareInDaemon(
    document,
    clientPublicationKey,
    packageInput,
  );
}

export async function republishWorkspaceTemplateShare(
  externalId: string,
  document: SharedWorkspaceTemplateDocument,
  packageInput: {
    audience?: WorkspaceTemplateShareAudience;
    teamId?: string;
    organizationId?: string;
    capabilityPackage?: PipelinePackageRef | null;
    committedPackageUploadId?: string;
  } = {},
): Promise<{ pinnedContentHash: string }> {
  return republishTemplateShareInDaemon(externalId, document, packageInput);
}

export async function listWorkspaceTemplateShares(
  request: ListWorkspaceTemplateSharesRequest = {},
): Promise<ListWorkspaceTemplateSharesResponse> {
  return listSharedTemplatesInDaemon(request);
}

export async function revokeWorkspaceTemplateShare(
  externalId: string,
): Promise<void> {
  await revokeTemplateShareInDaemon(externalId);
}

export async function getWorkspaceTemplateShareSnapshot(
  externalId: string,
  expectedContentHash?: string,
  options: { readonly readPluginPins?: boolean } = {},
): Promise<PublicWorkspaceTemplateShareSnapshot> {
  return getTemplateShareSnapshotInDaemon(
    externalId,
    expectedContentHash,
    options,
  );
}

function publicBlueprintPackagePath(
  externalId: string,
  clientKey?: string,
): string {
  const base = `${PUBLIC_PACKAGE_PREFIX}/${encodeURIComponent(externalId)}`;
  return clientKey === undefined
    ? `${base}/package`
    : `${base}/skills/${encodeURIComponent(clientKey)}/package`;
}

export async function getPublicBlueprintPackage(
  externalId: string,
  expectedPackageDigest: string,
  clientKey?: string,
): Promise<PipelinePackageDownload> {
  const query = new URLSearchParams({ expectedPackageDigest });
  try {
    return await withPackageVersionNegotiation((headers) =>
      requestCanopyCloudPublicJson<PipelinePackageDownload>(
        `${publicBlueprintPackagePath(externalId, clientKey)}?${query.toString()}`,
        { headers },
      ),
    );
  } catch (error) {
    if (!isNotFound(error)) throw error;
    const base = `${SCOPED_PACKAGE_PREFIX}/${encodeURIComponent(externalId)}`;
    const path =
      clientKey === undefined
        ? `${base}/package`
        : `${base}/skills/${encodeURIComponent(clientKey)}/package`;
    return withPackageVersionNegotiation((headers) =>
      requestCanopyCloudJson<PipelinePackageDownload>(
        `${path}?${query.toString()}`,
        { headers },
      ),
    );
  }
}

export async function getPublicBlueprintPackageBlob(
  externalId: string,
  expectedPackageDigest: string,
  sha256: string,
  clientKey?: string,
): Promise<Uint8Array> {
  const query = new URLSearchParams({ expectedPackageDigest });
  try {
    return new Uint8Array(
      await withPackageVersionNegotiation((headers) =>
        requestCanopyCloudPublicBinary(
          `${publicBlueprintPackagePath(externalId, clientKey)}/blobs/${encodeURIComponent(sha256)}?${query.toString()}`,
          { headers },
        ),
      ),
    );
  } catch (error) {
    if (!isNotFound(error)) throw error;
    const base = `${SCOPED_PACKAGE_PREFIX}/${encodeURIComponent(externalId)}`;
    const path =
      clientKey === undefined
        ? `${base}/package`
        : `${base}/skills/${encodeURIComponent(clientKey)}/package`;
    return new Uint8Array(
      await withPackageVersionNegotiation((headers) =>
        requestCanopyCloudBinary(
          `${path}/blobs/${encodeURIComponent(sha256)}?${query.toString()}`,
          { headers },
        ),
      ),
    );
  }
}
