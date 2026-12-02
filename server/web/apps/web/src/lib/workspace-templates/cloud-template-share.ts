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

/**
 * A cloud project's template share, for the settings dialog's Share tab:
 * the `/api/cloud/workspaces/:workspaceId/template-share` route and the web
 * core's `core.workspace.templateShare.*` (CAN-6924) both call these.
 *
 * The publish contract itself lives on the source-agnostic
 * `/api/v1/[brandNamespace]/workspace-template-shares` route, but a browser
 * client cannot build the document: inlining custom skills and mapping
 * `marketplace:<uuid>` selections back to portable GitHub refs are both
 * server-side reads. This builds the document from the caller's own
 * workspace settings and then calls the same service the v1 route does, so
 * both authors share one identity and one hash.
 */

export interface CloudTemplateShareCaller {
  readonly user: CurrentCanopyApiUser;
  readonly brandExternalId: string;
  readonly workspaceId: string;
  /** Scopes the owned-workspace read so settings and owner share one query. */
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
  /** Resolved before a caller's transaction, whose connection it can't share. */
  readonly resolvedAudience?: ResolvedTemplateAudience;
}

/**
 * The project's saved settings and owner, read with the ownership check.
 * The web core reads them before its transaction opens: a read on the global
 * client inside it would wait for a second pool connection.
 */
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

/**
 * The source workspace's owner (CAN-3458). The document resolves its refs
 * through that owner's lanes, as the workspace's own chats do.
 */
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

/**
 * Current share state plus freshness. `upToDate` compares the stored pin
 * against a freshly built document rather than asking the client to hash
 * anything — the client stores the server hash verbatim.
 */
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

/** Publish on first share, republish in place afterwards. */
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
  // Read in the same transaction, which a new share is not yet visible outside.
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

/**
 * Stop sharing: revokes the link and clears the workspace's stored pin.
 * False when nothing was shared.
 */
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
