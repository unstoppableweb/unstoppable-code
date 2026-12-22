import {
  agentContextSnapshot,
  agentResourceContextEnabled,
  assertAgentContext,
  assertAgentContextSnapshot,
} from './resource-lanes';
import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import { createResourceInstallReceiptsStore } from '../lib/resource-install-receipts';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { getSharedAgent } from './canopy-server-client';
import { createHash } from 'node:crypto';
import {
  type AgentModelDefinition,
  type AgentModelRegistryEntry,
  type DeleteAgentModelRequest,
  type SaveAgentModelRequest,
  type SharedAgentDetail,
  type SharedAgentDocument,
} from '@canopy/execution-engine/types/agent-models';
import {
  initAgentModels,
  isAgentModel,
  isBaseModelSelectableForAgent,
  type ChatModel,
  type ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  isAgentDefaultBaseModel,
  isValidSharedAgentModelId,
} from '@canopy/protocol/agents';
import type { CoreAgentDefinitionsRemovedProvenance } from '@canopy/protocol/canopy-core';
import { logMainProcessError } from '../lib/main-process-logging';
import { markAgentModelsLoaded } from '../lib/preferences-store';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import {
  recordSharedItemInstall,
  recordSharedItemUninstall,
} from '../canopy-cloud/shared-item-subscriptions';
import {
  getDaemonAgentDefinitionsRoute,
  unwrapAgentDefinitionsError,
} from '../canopy-runtime/daemon-agent-definitions-route';
import {
  getDaemonAgentSharingRoute,
  unwrapAgentSharingError,
} from '../canopy-runtime/daemon-agent-sharing-route';

export function assertBaseModel(baseModel: ChatModel): void {
  if (isAgentModel(baseModel)) {
    throw new Error(
      'Agent base model must be a provider model, not another Agent.',
    );
  }
  if (
    !isAgentDefaultBaseModel(baseModel) &&
    !isBaseModelSelectableForAgent(baseModel)
  ) {
    throw new Error(`Base model "${String(baseModel)}" is not available.`);
  }
}

/**
 * Drop the install subscriptions an Agent's provenance names: a team or
 * organization import and a Public import. The author's own share link
 * (`remoteId` alone) is not an install.
 */
function unregisterAgentInstalls(
  agent: Pick<
    AgentModelDefinition,
    'id' | 'importedFromRemoteId' | 'publicShareExternalId'
  >,
): void {
  if (agent.importedFromRemoteId !== undefined)
    recordSharedItemUninstall({
      kind: 'agent',
      remoteId: agent.importedFromRemoteId,
      sourceKind: 'shared',
      localId: agent.id,
    });
  if (agent.publicShareExternalId !== undefined)
    recordSharedItemUninstall({
      kind: 'agent',
      remoteId: agent.publicShareExternalId,
      sourceKind: 'public',
      localId: agent.id,
    });
}

function unregisterProvenance(
  provenance: CoreAgentDefinitionsRemovedProvenance | undefined,
): void {
  if (!provenance) return;
  unregisterAgentInstalls(provenance);
}

export function registerPublicAgentImport(agent: AgentModelDefinition): void {
  if (agent.publicShareExternalId === undefined) return;
  recordSharedItemInstall({
    kind: 'agent',
    remoteId: agent.publicShareExternalId,
    sourceKind: 'public',
    contentHash: agent.publicShareContentHash ?? null,
    localId: agent.id,
  });
}

// ---------------------------------------------------------------------------
// Agent-definitions slice (CAN-3166): served exclusively by core-daemon via
// `core.agentDefinitions.*` with no legacy Electron main writer.
// ---------------------------------------------------------------------------

export async function listAgentModels(): Promise<AgentModelDefinition[]> {
  try {
    const { agents } = await getDaemonAgentDefinitionsRoute().list({
      resourceContextEnabled: agentResourceContextEnabled(),
    });
    return await filterStoredAgentContexts(agents);
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

/**
 * How a stored Agent's context check treats an imported Agent with no install
 * receipt yet. By default the check records the missing receipt once the
 * remote Agent authorizes. A read-only caller (core-daemon's composer facts,
 * CAN-9911) passes `recordMissingReceipt: false`: the same authorization runs
 * and nothing is written, so the receipt is recorded by the next check that
 * may write (a turn, a save).
 */
export interface StoredAgentContextCheck {
  readonly recordMissingReceipt?: boolean;
}

export async function getAgentModel(
  id: string,
  projectId?: string,
  check?: StoredAgentContextCheck,
): Promise<AgentModelDefinition | null> {
  if (!isValidSharedAgentModelId(id)) {
    // No stored Agent can have this id; answer null as the file read did,
    // after the same context check, instead of the daemon's invalid_argument.
    await assertStoredAgentContext(id, projectId, undefined, check);
    return null;
  }
  try {
    const { agent } = await getDaemonAgentDefinitionsRoute().get({
      id,
      resourceContextEnabled: agentResourceContextEnabled(),
    });
    await assertStoredAgentContext(
      id,
      projectId,
      agent?.importedFromRemoteId ?? agent?.remoteId,
      check,
    );
    return agent;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function saveAgentModel(
  request: SaveAgentModelRequest,
  // Main-process package finalization only; never accepted from the IPC DTO.
  importedContentHash?: string,
): Promise<AgentModelDefinition> {
  assertBaseModel(request.baseModel);
  const resourceContextEnabled = agentResourceContextEnabled();
  try {
    if (request.id) {
      // The get and save are separate IPC calls; agent metadata could
      // change between them. This is an inherent limitation of the
      // two-call pattern. The daemon's internal lock prevents concurrent
      // daemon writes, but remote-metadata updates (writeAgentRemoteMetadata)
      // can still race the context check here.
      const { agent: existing } = await getDaemonAgentDefinitionsRoute().get({
        id: request.id,
        resourceContextEnabled,
      });
      await assertStoredAgentContext(
        request.id,
        undefined,
        existing?.importedFromRemoteId ?? existing?.remoteId,
      );
    }
    const { agent } = await getDaemonAgentDefinitionsRoute().save({
      ...(request.id !== undefined ? { id: request.id } : {}),
      name: request.name,
      ...(request.modelIdSlug !== undefined
        ? { modelIdSlug: request.modelIdSlug }
        : {}),
      baseModel: request.baseModel,
      instructions: request.instructions,
      // Drop unknown keys the renderer may send; the protocol schema is strict.
      pluginSelections: normalizePluginSelections(request.pluginSelections),
      ...(importedContentHash !== undefined
        ? { expectedImportedContentHash: importedContentHash }
        : {}),
      resourceContextEnabled,
    });
    return agent;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function deleteAgentModel(
  id: string,
  importedShare?: DeleteAgentModelRequest['importedShare'],
  // Main-process package rollback only; never accepted from the IPC DTO.
  rollbackContentHash?: string,
): Promise<boolean> {
  // No stored Agent can have this id (the file read answered false).
  if (!isValidSharedAgentModelId(id)) return false;
  const resourceContextEnabled = agentResourceContextEnabled();
  try {
    const { agent: existing } = await getDaemonAgentDefinitionsRoute().get({
      id,
      resourceContextEnabled,
    });
    await assertStoredAgentContext(
      id,
      undefined,
      existing?.importedFromRemoteId ?? existing?.remoteId,
    );
    const result = await getDaemonAgentDefinitionsRoute().delete({
      id,
      ...(importedShare !== undefined ? { importedShare } : {}),
      ...(rollbackContentHash !== undefined ? { rollbackContentHash } : {}),
      resourceContextEnabled,
    });
    unregisterProvenance(result.removedProvenance);
    return result.deleted;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function findInstalledPublicAgent(
  document: SharedAgentDocument,
  pluginSelections: ChatTabPluginSelections,
  externalId: string,
  contentHash: string,
): Promise<AgentModelDefinition | null> {
  try {
    const { agent } = await getDaemonAgentDefinitionsRoute().detectPublic({
      agent: document,
      externalId,
      contentHash,
      resolvedPluginSelections: pluginSelections,
      resourceContextEnabled: agentResourceContextEnabled(),
    });
    return agent;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function importPublicAgent(
  document: SharedAgentDocument,
  pluginSelections: ChatTabPluginSelections,
  externalId: string,
  contentHash: string,
): Promise<AgentModelDefinition> {
  assertBaseModel(document.baseModel);
  try {
    const result = await getDaemonAgentDefinitionsRoute().importPublic({
      agent: document,
      externalId,
      contentHash,
      resolvedPluginSelections: pluginSelections,
      resourceContextEnabled: agentResourceContextEnabled(),
    });
    registerPublicAgentImport(result.agent);
    return result.agent;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function uninstallPublicAgent(
  agentId: string,
  externalId: string,
  contentHash: string,
): Promise<boolean> {
  const resourceContextEnabled = agentResourceContextEnabled();
  try {
    await assertStoredAgentContext(agentId);
    const result = await getDaemonAgentDefinitionsRoute().uninstallPublic({
      agentId,
      externalId,
      contentHash,
      resourceContextEnabled,
    });
    unregisterProvenance(result.removedProvenance);
    return result.deleted;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

// ---------------------------------------------------------------------------
// Untouched sibling-slice helpers (agent sharing, organization capabilities,
// and install-subscription backfill). Owned by the agent-sharing slice.
// ---------------------------------------------------------------------------

/**
 * Every stored Agent, across all contexts, for the one-time install
 * subscription backfill. Reads provenance only, from core-daemon (the only
 * writer of agent-models.json, CAN-9909); fails closed when the
 * daemon can't answer, so the backfill retries instead of recording none.
 */
export async function listAgentModelsForInstallBackfill(): Promise<
  AgentModelDefinition[]
> {
  try {
    const { agents } = await getDaemonAgentDefinitionsRoute().list({
      resourceContextEnabled: false,
    });
    return agents;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

/**
 * Removes an Agent copy the organization capabilities layer made once its
 * organization's set no longer holds it (CAN-6237, phase 10a). A copy the
 * person changed, or that is not an import, is left as it is: it is theirs
 * now. No workspace context check: the layer removes only its own copies.
 */
export async function removeOrganizationAgentCopy(
  id: string,
): Promise<boolean> {
  try {
    const result = await getDaemonAgentSharingRoute().removeOrganizationCopy({
      agentId: id,
    });
    if (result.removed) {
      unregisterProvenance(result.removedProvenance);
    }
    return result.removed;
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

async function loadAgentModelRegistryEntries(): Promise<
  AgentModelRegistryEntry[]
> {
  const agents = await listAgentModels();
  return agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    baseModel: agent.baseModel,
    instructions: agent.instructions,
    pluginSelections: agent.pluginSelections,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    available: false,
  }));
}

let authorizedRegistryContext: string | undefined;

/** Synchronous preload snapshots may only reuse a main-authorized context. */
export function agentModelRegistryContextCurrent(): boolean {
  if (!agentResourceContextEnabled()) return true;
  const service = getWorkspaceContextService();
  const state = service.getState();
  return (
    authorizedRegistryContext ===
    JSON.stringify([service.accountEpoch(), state.revision, state.context])
  );
}

export async function refreshAgentModelsFromStore(): Promise<void> {
  if (!agentResourceContextEnabled()) {
    initAgentModels(await loadAgentModelRegistryEntries());
    authorizedRegistryContext = undefined;
    markAgentModelsLoaded();
    return;
  }
  const snapshot = await agentContextSnapshot();
  const entries = await loadAgentModelRegistryEntries();
  await assertAgentContextSnapshot(snapshot);
  initAgentModels(entries);
  authorizedRegistryContext = snapshot;
  markAgentModelsLoaded();
}

export async function assertStoredAgentContext(
  localId: string,
  projectId?: string,
  remoteId?: string,
  check?: StoredAgentContextCheck,
): Promise<void> {
  if (!agentResourceContextEnabled()) return;
  const snapshot = await agentContextSnapshot();
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  const binding = await createResourceInstallReceiptsStore(
    accountId ?? 'signed-out',
  ).findLocal('agents', localId);
  await assertAgentContextSnapshot(snapshot);
  if (!binding && remoteId) {
    const detail = await getSharedAgent(remoteId);
    await assertAgentContext({ owner: detail.owner }, projectId);
    await assertAgentContextSnapshot(snapshot);
    if (check?.recordMissingReceipt === false) return;
    await recordSharedAgentInstall(detail, localId);
    await assertAgentContextSnapshot(snapshot);
    return;
  }
  if (!binding) {
    await assertAgentContext(
      {
        owner: { type: 'user', id: 'local', name: null },
      },
      projectId,
    );
    await assertAgentContextSnapshot(snapshot);
    return;
  }
  if (!accountId || binding.accountId !== accountId) {
    await assertAgentContext({ owner: undefined });
    throw new Error('Agent unavailable (access-removed)');
  }
  // An install receipt is provenance, never a grant: reauthorize the remote id.
  const detail = await getSharedAgent(binding.receipt.remoteId);
  await assertAgentContext(
    {
      owner: detail.owner,
      provenance: binding.receipt,
    },
    projectId,
  );
  await assertAgentContextSnapshot(snapshot);
}

export async function recordSharedAgentInstall(
  detail: SharedAgentDetail,
  localId: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!agentResourceContextEnabled()) return;
  const snapshot = await agentContextSnapshot();
  await assertAgentContext({ owner: detail.owner });
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  if (!accountId) throw new Error('Agent unavailable (access-removed)');
  const owner = classifyResourceOwner(detail.owner, { strict: true });
  if (owner === 'unknown')
    throw new Error('Agent unavailable (unknown-provenance)');
  await assertAgentContextSnapshot(snapshot);
  // A withdrawn host request must not leave a receipt after the daemon refused its write.
  signal?.throwIfAborted();
  await createResourceInstallReceiptsStore(accountId).record({
    family: 'agents',
    remoteId: detail.id,
    localResourceIds: [localId],
    shareScope: detail.shareScope ?? 'private',
    ownerContext:
      typeof owner === 'object'
        ? { kind: 'organization', organizationId: owner.organizationId }
        : { kind: 'personal' },
    hash: createHash('sha256')
      .update(JSON.stringify(detail.agent))
      .digest('hex'),
    authorizedAt: new Date().toISOString(),
  });
  await assertAgentContextSnapshot(snapshot);
}

async function filterStoredAgentContexts<
  T extends { id: string; remoteId?: string; importedFromRemoteId?: string },
>(rows: T[]): Promise<T[]> {
  if (!agentResourceContextEnabled()) return rows;
  const snapshot = await agentContextSnapshot();
  const allowed = await Promise.all(
    rows.map(async (row): Promise<boolean> => {
      try {
        await assertStoredAgentContext(
          row.id,
          undefined,
          row.importedFromRemoteId ?? row.remoteId,
        );
        return true;
      } catch {
        return false;
      }
    }),
  );
  await assertAgentContextSnapshot(snapshot);
  return rows.filter((_row, index) => allowed[index]);
}

/** An organization-origin copy must not be republished as a portable private copy. */
export async function assertAgentShareOrigin(
  localId: string,
  destinationOwner: unknown,
): Promise<void> {
  if (!agentResourceContextEnabled()) return;
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  const binding = await createResourceInstallReceiptsStore(
    accountId ?? 'signed-out',
  ).findLocal('agents', localId);
  if (binding?.receipt.ownerContext.kind !== 'organization') return;
  const resource: ResourceContextInput['resource'] = {
    owner: { type: 'system' },
    provenance: binding.receipt,
  };
  await assertAgentDestination(resource, destinationOwner);
}

export async function assertAgentOwnerDestination(
  sourceOwner: unknown,
  destinationOwner: unknown,
): Promise<void> {
  if (typeof classifyResourceOwner(sourceOwner, { strict: true }) !== 'object')
    return;
  await assertAgentDestination({ owner: sourceOwner }, destinationOwner);
}

async function assertAgentDestination(
  resource: ResourceContextInput['resource'],
  destinationOwner: unknown,
): Promise<void> {
  const owner = classifyResourceOwner(destinationOwner, { strict: true });
  const { getResourceContextPolicyService } =
    await import('../services/resource-context-policy-service');
  const decision = await getResourceContextPolicyService().decide({
    resource,
    invocation: {
      mode: 'foreground',
      context: getWorkspaceContextService().getState().context,
    },
    target: {
      workspaceOwner:
        typeof owner === 'object'
          ? { kind: 'organization', organizationId: owner.organizationId }
          : { kind: 'personal' },
    },
  });
  if (!decision.allow)
    throw new Error(`Agent unavailable (${decision.reason})`);
}

/** Background retries after a failed startup read (about two minutes in all). */
const STARTUP_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000, 60_000,
];

/**
 * Startup's first Agent list read. Agent definitions are served by
 * core-daemon, so the read can fail while the daemon is unavailable; that
 * must never keep the main window from opening. On failure the registry stays
 * empty (and not marked loaded), and the read is retried in the background;
 * `onRecovered` runs after a later read succeeds.
 */
export async function refreshAgentModelsAtStartup(
  onRecovered: () => void,
  delaysMs: readonly number[] = STARTUP_RETRY_DELAYS_MS,
): Promise<void> {
  try {
    await refreshAgentModelsFromStore();
    return;
  } catch (error) {
    logMainProcessError(
      'Agent models are unavailable at startup; retrying in the background:',
      error,
    );
  }
  const retry = (attempt: number): void => {
    const delayMs = delaysMs[attempt];
    if (delayMs === undefined) return;
    const timer = setTimeout(() => {
      refreshAgentModelsFromStore().then(onRecovered, (error: unknown) => {
        if (attempt + 1 >= delaysMs.length) {
          logMainProcessError('Agent models are still unavailable:', error);
        }
        retry(attempt + 1);
      });
    }, delayMs);
    timer.unref?.();
  };
  retry(0);
}
