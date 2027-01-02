import { toAppError } from '@canopy/protocol/app-errors';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isDeepStrictEqual } from 'node:util';
import { normalizeShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import { requireProviderForModel } from '@canopy/desktop-shared/types';
import { BRAND } from '@canopy/brand/current';
import {
  normalizePinnedShareablePluginRef,
  publicShareSnapshotApiPath,
  type PinnedShareablePluginRef,
  type PublicAgentShareSnapshot,
} from '@canopy/protocol';
import {
  isAgentDefaultBaseModel,
  serializeSharedAgentForHash,
  validateSharedAgentDocument,
} from '@canopy/protocol/agents';
import {
  SHARED_AGENT_READER_VERSION,
  SHARED_AGENT_READER_VERSION_HEADER,
} from '@canopy/protocol/canopy-core';
import {
  emptyPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  AgentModelDefinition,
  SharedAgentDocument,
  ListSharedAgentsRequest,
  ListSharedAgentsResponse,
  SharedAgentDetail,
} from '@canopy/execution-engine/types/agent-models';
import {
  requestCanopyCloudBinary,
  requestCanopyCloudPublicBinary,
  requestCanopyCloudPublicJson,
} from '../canopy-cloud/client';
import {
  getDaemonAgentSharingRoute,
  unwrapAgentSharingError,
} from '../canopy-runtime/daemon-agent-sharing-route';
import {
  withPackageVersionNegotiation,
  type PipelinePackageDownload,
} from '../pipelines/canopy-server-client';

const PACKAGE_API_PREFIX = '/api/v1';

export async function listSharedAgents(
  request: ListSharedAgentsRequest,
): Promise<ListSharedAgentsResponse> {
  try {
    return await getDaemonAgentSharingRoute().list(request);
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

type SharedAgentReadFollower = (agentId: string) => (error: unknown) => void;

let followRead: SharedAgentReadFollower = () => () => undefined;

export function followSharedAgentReads(
  follower: SharedAgentReadFollower,
): void {
  followRead = follower;
}

export async function getSharedAgent(
  agentId: string,
): Promise<SharedAgentDetail> {
  const failed = followRead(agentId);
  try {
    return await readSharedAgent(agentId);
  } catch (error) {
    failed(error);
    throw error;
  }
}

async function readSharedAgent(agentId: string): Promise<SharedAgentDetail> {
  try {
    const result = await getDaemonAgentSharingRoute().get({ agentId });
    return result.agent;
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

export async function getAgentPackageBlob(
  agentId: string,
  expectedPackageDigest: string,
  sha256: string,
): Promise<Uint8Array> {
  const query = new URLSearchParams({ expectedPackageDigest });
  return new Uint8Array(
    await withPackageVersionNegotiation((headers) =>
      requestCanopyCloudBinary(
        `${PACKAGE_API_PREFIX}/agents/${encodeURIComponent(agentId)}/package/blobs/${encodeURIComponent(sha256)}?${query.toString()}`,
        { headers },
      ),
    ),
  );
}

export async function getPublicAgentPackage(
  externalId: string,
  expectedPackageDigest: string,
): Promise<PipelinePackageDownload> {
  const query = new URLSearchParams({ expectedPackageDigest });
  return withPackageVersionNegotiation((headers) =>
    requestCanopyCloudPublicJson<PipelinePackageDownload>(
      `${PACKAGE_API_PREFIX}/public-shares/agents/${encodeURIComponent(externalId)}/package?${query.toString()}`,
      { headers },
    ),
  );
}

const PUBLIC_AGENT_CHANGED =
  'The shared Agent changed. Refresh and review it before importing.';

function mayBePinned(ref: SharedAgentDocument['plugins'][number]): boolean {
  return (
    (ref.type === 'plugin' || ref.type === 'claude_plugin') &&
    ref.marketplace.type === 'github'
  );
}

export async function pinnedPublicAgentPlugins(
  externalId: string,
  contentHash: string,
  reviewed: SharedAgentDocument,
): Promise<PinnedShareablePluginRef[]> {
  if (!reviewed.plugins.some(mayBePinned)) return reviewed.plugins;
  const snapshot = await requestCanopyCloudPublicJson<PublicAgentShareSnapshot>(
    publicShareSnapshotApiPath(BRAND.web.apiNamespace, 'agent', externalId),
    {
      headers: {
        [SHARED_AGENT_READER_VERSION_HEADER]: String(
          SHARED_AGENT_READER_VERSION,
        ),
      },
    },
  );
  const validation = validateSharedAgentDocument(snapshot.agent);
  if (!validation.ok) throw new Error(validation.error);
  if (
    snapshot.contentHash !== contentHash ||
    serializeSharedAgentForHash(validation.document) !==
      serializeSharedAgentForHash(reviewed)
  )
    throw new Error(PUBLIC_AGENT_CHANGED);
  return validation.document.plugins.map((ref) =>
    normalizePinnedShareablePluginRef(ref),
  );
}

export async function getPublicAgentPackageBlob(
  externalId: string,
  expectedPackageDigest: string,
  sha256: string,
): Promise<Uint8Array> {
  const query = new URLSearchParams({ expectedPackageDigest });
  return new Uint8Array(
    await withPackageVersionNegotiation((headers) =>
      requestCanopyCloudPublicBinary(
        `${PACKAGE_API_PREFIX}/public-shares/agents/${encodeURIComponent(externalId)}/package/blobs/${encodeURIComponent(sha256)}?${query.toString()}`,
        { headers },
      ),
    ),
  );
}

async function authorizedAgentDocument(
  source: AgentModelDefinition,
  document: SharedAgentDocument,
): Promise<SharedAgentDocument> {
  const plugins = document.plugins.map(normalizeShareablePluginRef);
  const selections = emptyPluginSelections();
  if (plugins.length > 0) {
    const { loadShareablePluginCatalog, resolveShareablePluginRefs } =
      await import('../plugins/shareable-plugin-resolution');
    const matches = resolveShareablePluginRefs(
      plugins,
      await loadShareablePluginCatalog(),
      isAgentDefaultBaseModel(source.baseModel)
        ? {}
        : { providerType: requireProviderForModel(source.baseModel) },
    );
    for (const match of matches) {
      if (match.matchState === 'unmatched')
        throw new Error('Agent plugins do not match stored source');
      if (match.selection.kind === 'skill') {
        selections.skillRefs.push({
          sourceId: match.selection.sourceId,
          skillName: match.selection.skillName,
        });
      } else {
        selections.pluginRefs.push({
          marketplaceId: match.selection.marketplaceId,
          pluginName: match.selection.pluginName,
        });
      }
    }
  }
  const stored = normalizePluginSelections(source.pluginSelections);
  if (
    stored.collectionIds.length > 0 ||
    (stored.mcpServerRefs?.length ?? 0) > 0 ||
    (stored.mcpHttpAuthPreferences?.length ?? 0) > 0 ||
    !isDeepStrictEqual(
      stored.skillRefs,
      normalizePluginSelections(selections).skillRefs,
    ) ||
    !isDeepStrictEqual(
      stored.pluginRefs,
      normalizePluginSelections(selections).pluginRefs,
    )
  ) {
    throw new Error('Agent plugins do not match stored source');
  }
  return {
    version: 1,
    id: source.id,
    name: source.name,
    baseModel: source.baseModel,
    instructions: source.instructions,
    plugins,
  };
}

export async function automationAgentPluginsMatch(
  local: AgentModelDefinition,
  detail: SharedAgentDetail,
): Promise<boolean> {
  try {
    await authorizedAgentDocument(local, detail.agent);
    return true;
  } catch (error: unknown) {
    const failure = toAppError(error);
    if (failure?.kind === 'defect')
      logMainProcessWarn('Could not compare shared Agent plugins', failure);
    return false;
  }
}

export async function automationAgentPackageMatches(
  local: AgentModelDefinition,
  detail: SharedAgentDetail,
): Promise<boolean> {
  if (!detail.package) return false;
  const { findCapabilityPackageInstallByOwner } =
    await import('../pipelines/pipeline-package-install-store');
  const { getDataDir } = await import('../lib/paths');
  const receipt = await findCapabilityPackageInstallByOwner(getDataDir(), {
    kind: 'agent',
    localId: local.id,
  });
  return (
    receipt !== null &&
    receipt.distributionMode !== 'definition_only' &&
    receipt.packageDigest === detail.package.digest &&
    receipt.originExternalId === detail.id &&
    receipt.supportingFilesComplete !== false &&
    local.contentHash !== undefined &&
    receipt.localContentHash === local.contentHash
  );
}
