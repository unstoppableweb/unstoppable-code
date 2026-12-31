import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED as daemonSharing } from '@canopy/core-runtime/node/cloud-account/activation';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import { assertResourceShareDestination } from '../lib/resource-share-context';
import { assertShareScopeTarget } from '../lib/share-scope-target';
import {
  SHARED_AUTOMATION_READER_VERSION,
  SHARED_AUTOMATION_READER_VERSION_HEADER,
  isSharedAutomationContentHash,
  validateSharedAutomationDocument,
  type SharedAutomationSummary,
} from '@canopy/protocol/automations';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { findInstalledAutomationAgent } from '@canopy/desktop-shared/lib/automation-agent';
import {
  getSharedAgent,
  automationAgentPackageMatches,
  automationAgentPluginsMatch,
} from '../agents/canopy-server-client';
import { listAgentModels } from '../agents/agent-model-store';
import {
  resourceContextEnabled,
  resourceContextSnapshot,
  assertResourceContextSnapshot,
  assertResourceContext,
  assertResourceContextForContext,
  resourceAccountSnapshot,
  assertResourceAccountSnapshot,
} from '../lib/resource-context';
import { createResourceLaneInventory } from '../lib/resource-inventory';
import { ShareOperationError } from '../sharing/share-operation-result';
import { BRAND } from '@canopy/brand/current';
import type { PinnedShareablePluginRef } from '@canopy/protocol/plugins';
import type {
  CreateSharedAutomationIpcRequest,
  DeleteSharedAutomationIpcRequest,
  ListSharedAutomationsIpcRequest,
  UpdateSharedAutomationIpcRequest,
} from '@canopy/desktop-shared/types';
import type {
  ListSharedAutomationsResponse,
  SharedAutomationDetail,
  SharedAutomationDocument,
  SharedAutomationPublicShareInfo,
} from '@canopy/protocol/automations';
import {
  requestCanopyCloudJson,
  requestCanopyCloudJsonConditional,
  requestCanopyCloudNoContent,
} from '../canopy-cloud/client';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;

async function validateAutomationAgent(
  document: SharedAutomationDocument,
): Promise<void> {
  const config =
    'modelConfig' in document.action ? document.action.modelConfig : undefined;
  if (config?.agent && config.model) {
    const detail = await getSharedAgent(config.agent.remoteId);
    await findInstalledAutomationAgent(
      config.model,
      config.agent,
      detail,
      await listAgentModels(),
      automationAgentPluginsMatch,
      automationAgentPackageMatches,
    );
  }
}

const listLanes = createResourceLaneInventory<SharedAutomationSummary>();

export async function listSharedAutomations(
  request: ListSharedAutomationsIpcRequest,
): Promise<ListSharedAutomationsResponse> {
  if (daemonSharing) {
    // CAN-9910: core-daemon sends each page; main keeps each lane's page
    // and ETag, so the daemon only revalidates.
    const { sharedAutomationDaemon } = await import('./daemon-shared-route');
    const filters = {
      limit: request.limit,
      cursor: request.cursor || undefined,
      q: request.query || undefined,
      createdBy: request.createdBy,
    };
    if (!resourceContextEnabled()) return sharedAutomationDaemon.list(filters);
    const result = await listLanes(request, (lane, cursor, etag) =>
      sharedAutomationDaemon.listConditional(
        {
          ...filters,
          cursor,
          shareScope: lane.kind === 'personal' ? 'private' : 'organization',
          organizationId:
            lane.kind === 'organization' ? lane.organizationId : undefined,
        },
        etag,
      ),
    );
    return {
      automations: result.data,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }
  if (resourceContextEnabled()) {
    const result = await listLanes(request, async (lane, cursor, etag) => {
      const query = new URLSearchParams();
      if (request.limit !== undefined)
        query.set('limit', String(request.limit));
      if (cursor) query.set('cursor', cursor);
      if (request.query) query.set('q', request.query);
      if (request.createdBy) query.set('createdBy', request.createdBy);
      query.set(
        'shareScope',
        lane.kind === 'personal' ? 'private' : 'organization',
      );
      if (lane.kind === 'organization')
        query.set('organizationId', lane.organizationId);
      const response =
        await requestCanopyCloudJsonConditional<ListSharedAutomationsResponse>(
          `${API_PREFIX}/automations?${query.toString()}`,
          { etag },
        );
      return response.status === 'not-modified'
        ? response
        : {
            ...response,
            body: {
              data: response.body.automations,
              nextCursor: response.body.nextCursor ?? null,
            },
          };
    });
    return {
      automations: result.data,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }
  const query = new URLSearchParams();
  if (request.limit !== undefined) query.set('limit', String(request.limit));
  if (request.cursor) query.set('cursor', request.cursor);
  if (request.query) query.set('q', request.query);
  if (request.createdBy) query.set('createdBy', request.createdBy);
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  return requestCanopyCloudJson<ListSharedAutomationsResponse>(
    `${API_PREFIX}/automations${suffix}`,
  );
}

async function readSharedAutomation(
  automationId: string,
  snapshot?: string,
): Promise<SharedAutomationDetail> {
  if (daemonSharing)
    return (
      await import('./daemon-shared-route')
    ).sharedAutomationDaemon.getDetail(automationId, snapshot);
  return requestCanopyCloudJson<SharedAutomationDetail>(
    `${API_PREFIX}/automations/${encodeURIComponent(automationId)}`,
  );
}

/**
 * Fetch a shared automation and authorize its owner. A trusted caller
 * context (an agent's project owner) replaces the selected sidebar context.
 */
export async function getSharedAutomation(
  automationId: string,
  callerContext?: WorkspaceContext,
): Promise<SharedAutomationDetail> {
  if (callerContext !== undefined) {
    // A response fetched for another account must not pass this account's policy.
    const account = resourceContextEnabled()
      ? await resourceAccountSnapshot()
      : undefined;
    const detail = await readSharedAutomation(automationId);
    await assertResourceContextForContext(
      { owner: detail.owner },
      callerContext,
    );
    if (account !== undefined) await assertResourceAccountSnapshot(account);
    return detail;
  }
  const snapshot = resourceContextEnabled()
    ? await resourceContextSnapshot()
    : undefined;
  const detail = await readSharedAutomation(automationId, snapshot);
  await assertResourceContext({ owner: detail.owner });
  if (snapshot !== undefined) await assertResourceContextSnapshot(snapshot);
  return detail;
}

/**
 * CAN-10044 rule A5: a shared automation as a pin-reading reader (2) reads
 * it, for an install only. No resource-context check: the caller compares
 * it with the share it already reviewed and takes only plugin pins from it.
 */
export async function getPinnedSharedAutomation(
  automationId: string,
): Promise<SharedAutomationDetail> {
  return requestCanopyCloudJson<SharedAutomationDetail>(
    `${API_PREFIX}/automations/${encodeURIComponent(automationId)}`,
    {
      headers: {
        [SHARED_AUTOMATION_READER_VERSION_HEADER]: String(
          SHARED_AUTOMATION_READER_VERSION,
        ),
      },
    },
  );
}

/**
 * CAN-10044 rule A3: the published document with each GitHub plugin pinned
 * to the commit this computer reviewed. Any pin the caller's document
 * carries is dropped first, so a pin never comes from a renderer. A catalog
 * that can't be read publishes unpinned; a document the validator refuses
 * goes as it is, for the server to refuse.
 */
async function withReviewedAutomationPins(
  document: SharedAutomationDocument,
): Promise<SharedAutomationDocument> {
  const result = validateSharedAutomationDocument(document);
  if (!result.ok) return document;
  const { action } = result.document;
  if (action.type === 'worktree_pipeline') return result.document;
  const { withReviewedPluginPins } =
    await import('../plugins/workspace-template-authoring');
  const plugins = await withReviewedPluginPins(action.plugins).catch(
    () => action.plugins,
  );
  return { ...result.document, action: { ...action, plugins } };
}

/**
 * CAN-10044 rules B3 and C1: the body field with a workflow's plugin pins,
 * from this computer's catalog. An inline workflow's YAML is its own; a
 * packaged one's is `packagedYaml`, used only when it hashes to the
 * document's. None for any other document or when nothing is pinned (an
 * older web ignores the field).
 */
async function pipelinePluginPinsField(
  document: SharedAutomationDocument,
  packagedYaml: string | undefined,
): Promise<{ pipelinePluginPins?: PinnedShareablePluginRef[] }> {
  const result = validateSharedAutomationDocument(document);
  if (!result.ok || result.document.action.type !== 'worktree_pipeline')
    return {};
  const reviewed = result.document;
  try {
    const [{ workflowPluginPins }, { withReviewedPluginPins }] =
      await Promise.all([
        import('./shared-automation-install'),
        import('../plugins/workspace-template-authoring'),
      ]);
    const pins = await workflowPluginPins(
      reviewed,
      (refs) => withReviewedPluginPins(refs),
      // IPC input: anything but text is no YAML.
      typeof packagedYaml === 'string' ? packagedYaml : undefined,
    );
    return pins === undefined ? {} : { pipelinePluginPins: pins };
  } catch {
    // Pins never stop a publish: it goes unpinned.
    return {};
  }
}

// Pin the foreground policy checks to the account and selection that will
// authorize the write, including the time spent looking up reviewed pins.
async function shareWriteSnapshot(): Promise<string | undefined> {
  return daemonSharing && resourceContextEnabled()
    ? resourceContextSnapshot()
    : undefined;
}

export async function createSharedAutomation(
  request: Omit<CreateSharedAutomationIpcRequest, 'activityId'>,
): Promise<SharedAutomationDetail> {
  assertShareScopeTarget(request, 'a workflow');
  const snapshot = await shareWriteSnapshot();
  await validateAutomationAgent(request.automation);
  if (resourceContextEnabled()) {
    const destination = await assertResourceShareDestination(request);
    if (request.savedFrom) {
      const source = await getSharedAutomation(request.savedFrom.remoteId);
      if (
        typeof classifyResourceOwner(source.owner, { strict: true }) ===
        'object'
      ) {
        await assertResourceContext(
          { owner: source.owner },
          { workspaceOwner: destination },
        );
      }
    }
  }
  const automation = await withReviewedAutomationPins(request.automation);
  const fields = {
    ...(await pipelinePluginPinsField(
      request.automation,
      request.packagedWorkflowYaml,
    )),
    ...(request.shareScope ? { shareScope: request.shareScope } : {}),
    ...(request.shareScope === 'team' && request.teamId
      ? { teamId: request.teamId }
      : {}),
    ...(request.shareScope === 'organization' && request.organizationId
      ? { organizationId: request.organizationId }
      : {}),
    ...(request.savedFrom ? { savedFrom: request.savedFrom } : {}),
    ...(request.committedPackageUploadId
      ? { committedPackageUploadId: request.committedPackageUploadId }
      : {}),
  };
  if (daemonSharing)
    return (
      await import('./daemon-shared-route')
    ).sharedAutomationDaemon.create(
      {
        automationJson: JSON.stringify(automation),
        ...fields,
      },
      snapshot,
    );
  return requestCanopyCloudJson<SharedAutomationDetail>(
    `${API_PREFIX}/automations`,
    { method: 'POST', body: JSON.stringify({ automation, ...fields }) },
  );
}

export async function updateSharedAutomation(
  request: Omit<UpdateSharedAutomationIpcRequest, 'activityId'>,
): Promise<SharedAutomationDetail> {
  assertShareScopeTarget(request, 'a workflow');
  const keepsPublishedContent = request.keepsPublishedContent === true;
  const { expectedContentHash } = request;
  if (
    keepsPublishedContent &&
    !isSharedAutomationContentHash(expectedContentHash)
  ) {
    throw new ShareOperationError(
      'unavailable',
      'Reload the shared workflow before changing its audience.',
      'access',
    );
  }
  const snapshot = await shareWriteSnapshot();
  if (!keepsPublishedContent) await validateAutomationAgent(request.automation);

  const contextEnabled = resourceContextEnabled();
  const source =
    keepsPublishedContent || contextEnabled
      ? await getSharedAutomation(request.automationId)
      : undefined;
  let automation = request.automation;
  // A kept document keeps its stored pins: the web writes nothing for it.
  let pinsField: { pipelinePluginPins?: PinnedShareablePluginRef[] } = {};
  if (keepsPublishedContent) {
    if (source?.id !== request.automationId || !source.automation) {
      throw new ShareOperationError(
        'unavailable',
        'The shared workflow could not be loaded.',
        'access',
      );
    }
    if (source.contentHash !== expectedContentHash) {
      throw new ShareOperationError(
        'conflict',
        'The shared workflow changed. Review it and try again.',
        'access',
      );
    }
    automation = source.automation;
  } else {
    automation = await withReviewedAutomationPins(automation);
    pinsField = await pipelinePluginPinsField(
      automation,
      request.packagedWorkflowYaml,
    );
  }
  if (contextEnabled && source !== undefined && request.shareScope) {
    const destination = await assertResourceShareDestination(request);
    if (
      typeof classifyResourceOwner(source.owner, { strict: true }) === 'object'
    ) {
      await assertResourceContext(
        { owner: source.owner },
        { workspaceOwner: destination },
      );
    }
  }
  const fields = {
    ...pinsField,
    ...(expectedContentHash ? { expectedContentHash } : {}),
    ...(request.shareScope ? { shareScope: request.shareScope } : {}),
    ...(request.shareScope === 'team' && request.teamId
      ? { teamId: request.teamId }
      : {}),
    ...(request.shareScope === 'organization' && request.organizationId
      ? { organizationId: request.organizationId }
      : {}),
    ...(!keepsPublishedContent && request.committedPackageUploadId
      ? { committedPackageUploadId: request.committedPackageUploadId }
      : {}),
    ...(request.revokePublicShare
      ? { revokePublicShare: request.revokePublicShare }
      : {}),
  };
  if (daemonSharing)
    return (
      await import('./daemon-shared-route')
    ).sharedAutomationDaemon.update(
      {
        remoteId: request.automationId,
        automationJson: JSON.stringify(automation),
        ...fields,
      },
      snapshot,
    );
  return requestCanopyCloudJson<SharedAutomationDetail>(
    `${API_PREFIX}/automations/${encodeURIComponent(request.automationId)}`,
    { method: 'PUT', body: JSON.stringify({ automation, ...fields }) },
  );
}

export async function deleteSharedAutomation(
  request: DeleteSharedAutomationIpcRequest,
): Promise<void> {
  const snapshot = await shareWriteSnapshot();
  if (resourceContextEnabled()) await getSharedAutomation(request.automationId);
  if (daemonSharing)
    return (
      await import('./daemon-shared-route')
    ).sharedAutomationDaemon.delete(request.automationId, snapshot);
  await requestCanopyCloudNoContent(
    `${API_PREFIX}/automations/${encodeURIComponent(request.automationId)}`,
    { method: 'DELETE' },
  );
}

export async function publishAutomationPublicShare(
  automationId: string,
  expectedContentHash?: string,
): Promise<SharedAutomationPublicShareInfo> {
  if (
    expectedContentHash !== undefined &&
    !isSharedAutomationContentHash(expectedContentHash)
  ) {
    throw new Error('Invalid reviewed content hash');
  }
  // Check the owner in main before issuing the public link write.
  if (resourceContextEnabled()) await getSharedAutomation(automationId);
  if (daemonSharing)
    return (
      await import('./daemon-shared-route')
    ).sharedAutomationDaemon.publish(automationId, expectedContentHash);
  const response = await requestCanopyCloudJson<{
    publicShare: SharedAutomationPublicShareInfo;
  }>(
    `${API_PREFIX}/automations/${encodeURIComponent(automationId)}/public-share`,
    {
      method: 'POST',
      ...(expectedContentHash === undefined
        ? {}
        : { headers: { 'If-Match': `"${expectedContentHash}"` } }),
    },
  );
  return response.publicShare;
}

export async function revokeAutomationPublicShare(
  automationId: string,
): Promise<void> {
  if (resourceContextEnabled()) await getSharedAutomation(automationId);
  if (daemonSharing)
    return (
      await import('./daemon-shared-route')
    ).sharedAutomationDaemon.revoke(automationId);
  await requestCanopyCloudNoContent(
    `${API_PREFIX}/automations/${encodeURIComponent(automationId)}/public-share`,
    { method: 'DELETE' },
  );
}
