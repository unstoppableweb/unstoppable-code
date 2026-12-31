import 'server-only';
import {
  workspaceTemplateSharePath,
  type ResourceOwner,
  type WorkspaceTemplateShareAudience,
} from '@canopy/protocol';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  getWorkspaceCapabilityDefaults,
  getWorkspaceSettings,
  type CloudWorkspaceSettings,
} from '@/lib/cloud/cloud-service';
import {
  applyWorkspaceTemplateSettingsDraft,
  buildWorkspaceTemplateDocumentForUser,
} from '@/lib/workspace-templates/build-document';
import { WorkspaceTemplateServiceError } from '@/lib/workspace-templates/workspace-template-core';
import {
  hashWorkspaceTemplateDocument,
  listWorkspaceTemplateShares,
  publishWorkspaceTemplateShareForSource,
  resolveOwnedSourceWorkspaceId,
  revokeWorkspaceTemplateShare,
  type ResolvedTemplateAudience,
  type TemplateShareTransaction,
} from '@/lib/workspace-templates/workspace-template-service';

export interface CloudTemplateShareCaller {
  readonly user: CurrentCanopyApiUser;
  readonly brandExternalId: string;
  readonly workspaceId: string;
  readonly request: Request;
}

export interface CloudTemplateShare {
  readonly externalId: string;
  readonly sharePath: string;
  readonly pinnedContentHash: string | null;
  readonly upToDate: boolean;
  readonly omitted: { mcpServers: boolean; unresolvedRefs: string[] };
  readonly audience: WorkspaceTemplateShareAudience;
  readonly owner?: ResourceOwner;
}

export interface CloudTemplateSharePublishInput {
  readonly draft: unknown;
  readonly audience: WorkspaceTemplateShareAudience;
  readonly teamId?: string;
  readonly organizationId?: string;
  readonly resolvedAudience?: ResolvedTemplateAudience;
}

export interface CloudTemplateShareSource {
  readonly settings: CloudWorkspaceSettings;
  readonly ownerOrganizationId: number | null;
}

export async function readCloudTemplateShareSource(
  caller: CloudTemplateShareCaller,
): Promise<CloudTemplateShareSource> {
  return {
    settings: await getWorkspaceSettings(
      caller.user.id,
      caller.workspaceId,
      caller.request,
    ),
    ownerOrganizationId: await workspaceOwnerOrganizationId(caller),
  };
}

async function workspaceOwnerOrganizationId(
  caller: CloudTemplateShareCaller,
): Promise<number | null> {
  const defaults = await getWorkspaceCapabilityDefaults(
    caller.user.id,
    caller.workspaceId,
    caller.request,
  );
  return defaults.ownerOrganizationId;
}

export async function getCloudTemplateShare(
  caller: CloudTemplateShareCaller,
): Promise<CloudTemplateShare | null> {
  const settings = await getWorkspaceSettings(
    caller.user.id,
    caller.workspaceId,
    caller.request,
  );
  const externalId = settings.sharedTemplateExternalId ?? null;
  if (externalId === null) return null;
  const built = await buildWorkspaceTemplateDocumentForUser(
    caller.user,
    caller.brandExternalId,
    settings,
    await workspaceOwnerOrganizationId(caller),
    caller.user.id,
  );
  const summary = (await listWorkspaceTemplateShares(caller.user)).shares.find(
    (candidate) => candidate.externalId === externalId,
  );
  if (!summary) return null;
  return {
    externalId,
    sharePath: workspaceTemplateSharePath(externalId),
    pinnedContentHash: settings.sharedTemplateContentHash ?? null,
    upToDate:
      settings.sharedTemplateContentHash ===
      hashWorkspaceTemplateDocument(built.document),
    omitted: built.omitted,
    audience: summary.audience,
    owner: summary.owner,
  };
}

export async function publishCloudTemplateShare(
  caller: CloudTemplateShareCaller,
  source: CloudTemplateShareSource,
  input: CloudTemplateSharePublishInput,
  inTransaction?: TemplateShareTransaction,
): Promise<{ share: CloudTemplateShare; created: boolean }> {
  const persistedSettings = source.settings;
  const appliedDraft = applyWorkspaceTemplateSettingsDraft(
    persistedSettings,
    input.draft,
  );
  if (!appliedDraft.ok)
    throw new WorkspaceTemplateServiceError(400, appliedDraft.error);
  const built = await buildWorkspaceTemplateDocumentForUser(
    caller.user,
    caller.brandExternalId,
    appliedDraft.settings,
    source.ownerOrganizationId,
    caller.user.id,
    inTransaction?.tx,
  );
  const sourceCloudWorkspaceId = await resolveOwnedSourceWorkspaceId(
    caller.user.id,
    persistedSettings.externalId,
    inTransaction?.tx,
  );
  if (sourceCloudWorkspaceId === undefined) {
    throw new Error('Cloud workspace source identity is required.');
  }
  const published = await publishWorkspaceTemplateShareForSource(
    caller.user,
    sourceCloudWorkspaceId,
    built.document,
    {
      skillPackages: built.skillPackages,
      audience: input.audience,
      ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
      ...(input.organizationId === undefined
        ? {}
        : { organizationId: input.organizationId }),
      ...(input.resolvedAudience === undefined
        ? {}
        : { resolvedAudience: input.resolvedAudience }),
    },
    inTransaction,
  );
  const summary = (
    await listWorkspaceTemplateShares(caller.user, undefined, inTransaction?.tx)
  ).shares.find((candidate) => candidate.externalId === published.externalId);
  return {
    share: {
      externalId: published.externalId,
      sharePath: published.sharePath,
      pinnedContentHash: published.pinnedContentHash,
      upToDate: true,
      omitted: built.omitted,
      audience: summary?.audience ?? input.audience,
      ...(summary ? { owner: summary.owner } : {}),
    },
    created: published.created,
  };
}

export async function unpublishCloudTemplateShare(
  caller: CloudTemplateShareCaller,
  source: CloudTemplateShareSource,
  inTransaction?: TemplateShareTransaction,
): Promise<boolean> {
  const externalId = source.settings.sharedTemplateExternalId ?? null;
  if (externalId === null) return false;
  await revokeWorkspaceTemplateShare(caller.user, externalId, inTransaction);
  return true;
}
