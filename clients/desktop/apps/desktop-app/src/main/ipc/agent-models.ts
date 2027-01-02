import { invalidateAgentCatalogCompatibility } from '../remote-projection/agent-catalog-compatibility';
import { BrowserWindow } from 'electron';
import type { ShareOperationResult } from '@canopy/protocol/sharing';
import { shareFailureFromError } from '../sharing/share-operation-result';
import { agentResourceContextEnabled } from '../agents/resource-lanes';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  AgentModelDefinition,
  CreateSharedAgentRequest,
  AnalyzeAgentCapabilityPackageRequest,
  CommitAgentCapabilityPackageRequest,
  DeleteAgentModelRequest,
  DeleteSharedAgentRequest,
  ImportSharedAgentRequest,
  ImportSharedAgentResponse,
  ListSharedAgentsRequest,
  SaveAgentModelRequest,
  SharedAgentDetail,
  SharedAgentDocument,
  SharedAgentPublicShareInfo,
  UpdateSharedAgentRequest,
  DetectPublicAgentRequest,
  ImportPublicAgentRequest,
  UninstallPublicAgentRequest,
} from '@canopy/execution-engine/types/agent-models';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { requireProviderForModel } from '@canopy/desktop-shared/types';
import {
  getShareablePluginRefKey,
  normalizeShareablePluginRef,
  type PinnedShareablePluginRef,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import {
  isAgentDefaultBaseModel,
  validateSharedAgentDocument,
} from '@canopy/protocol/agents';
import { assertCanopyCloudCapability } from '../canopy-cloud/client';
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
import { registerIpcHandler } from './register';
import { validateAgentModelId, validateId } from '../lib/validation';
import {
  agentAnswerOwner,
  dropRemovedAgent,
  noteAgentAccount,
  refreshAgentModelsOrRecover,
  refuseSharedAgent,
  type AgentModelsRefresh,
} from '../lib/agent-models';
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import { matchSharedImportRefs } from '../plugins/shareable-plugin-resolution';
import {
  getSharedAgent,
  getPublicAgentPackage,
  getPublicAgentPackageBlob,
  pinnedPublicAgentPlugins,
} from '../agents/canopy-server-client';
import {
  assertBaseModel,
  deleteAgentModel,
  getAgentModel,
  listAgentModels,
  registerPublicAgentImport,
  saveAgentModel,
  uninstallPublicAgent,
} from '../agents/agent-model-store';
import {
  getDaemonAgentDefinitionsRoute,
  unwrapAgentDefinitionsError,
} from '../canopy-runtime/daemon-agent-definitions-route';
import {
  getDaemonAgentSharingRoute,
  isDefinitelyPreWriteAgentSharingError,
  unwrapAgentSharingError,
} from '../canopy-runtime/daemon-agent-sharing-route';
import type {
  CoreAgentPackageEnvironmentRequirement,
  CoreAgentPackageRequirementAvailability,
} from '@canopy/protocol/canopy-core';
import {
  pinnedRefKeys,
  prepareSharedImportRefs,
} from '../plugins/workspace-template-import';
import {
  batchedRequirementProbe,
  probePipelinePackageRequirement,
} from '../pipelines/pipeline-package-service';
import { installSubjectCapabilityPackage } from '../skills/skill-package-install';
import { mcpServerStatusLookups } from '../mcp/connection-status';
import { sendToWebContents } from '../lib/web-contents-send';
import { getMainWindow } from '../lib/main-window-focus';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { classifyError } from '@canopy/protocol/app-errors';

const AGENTS_CAPABILITY = 'agents-crud-v1';

async function assertAgentsSupported(): Promise<void> {
  await assertCanopyCloudCapability(AGENTS_CAPABILITY);
}

function announceAgentsChanged(
  getWindow: () => BrowserWindow | null = getMainWindow,
): void {
  const win = getWindow();
  if (win && !win.isDestroyed()) {
    sendToWebContents(win.webContents, IPC_CHANNELS.agentsChanged);
  }
}

const announceRecoveredAgents = (): void => announceAgentsChanged();

async function refreshAfterAgentMutation(
  getWindow: () => BrowserWindow | null,
): Promise<AgentModelsRefresh> {
  invalidateAgentCatalogCompatibility();
  const refreshed = await refreshAgentModelsOrRecover(
    [announceRecoveredAgents, broadcastModelRegistryUpdated],
    undefined,
    { publishes: true },
  );
  try {
    try {
      announceAgentsChanged(getWindow);
    } finally {
      broadcastModelRegistryUpdated();
    }
  } catch (thrown) {
    const error = thrown instanceof Error ? thrown : new Error(String(thrown));
    logMainProcessWarn('[agents] an Agent change was not announced', {
      error: error.message,
    });
    return refreshed.ok ? { ok: false, error } : refreshed;
  }
  return refreshed;
}

function agentAnswerFor<T>(owner: string, answer: T): T {
  if (owner !== agentAnswerOwner())
    throw new Error('Agent unavailable (context-mismatch)');
  return answer;
}

function emptySelections(): ChatTabPluginSelections {
  return { collectionIds: [], skillRefs: [], pluginRefs: [] };
}

function validateOptionalAgentModelId(
  value: string | undefined,
  label: string,
): void {
  if (value !== undefined) {
    validateAgentModelId(value, label);
  }
}

function validateSaveAgentRequest(request: SaveAgentModelRequest): void {
  validateOptionalAgentModelId(request.id, 'agent id');
}

async function localSelectionsFromShareableRefs(
  refs: ShareablePluginRef[],
  detail: Pick<SharedAgentDetail, 'agent'>,
): Promise<ChatTabPluginSelections> {
  const resolved = await resolveAgentShareableRefs(refs, detail, 'preview');
  if (resolved.unmatchedRefs.length > 0) {
    throw classifyError(
      new Error(
        "This share uses a plugin that isn't installed here. Install the share to add it.",
      ),
      'external.shared_plugin_not_installed',
    );
  }
  return resolved.selections;
}

async function resolveAgentShareableRefs(
  refs: readonly PinnedShareablePluginRef[],
  detail: Pick<SharedAgentDetail, 'agent'>,
  purpose: 'preview' | 'select' | 'install',
): Promise<{
  selections: ChatTabPluginSelections;
  matchedRefs: string[];
  unmatchedRefs: string[];
}> {
  const selections = emptySelections();
  if (refs.length === 0)
    return { selections, matchedRefs: [], unmatchedRefs: [] };
  if (purpose === 'install') await prepareSharedImportRefs(refs);
  const matches = await matchSharedImportRefs(refs, {
    preview: purpose === 'preview',
    pinnedKeys: pinnedRefKeys(refs),
    ...(isAgentDefaultBaseModel(detail.agent.baseModel)
      ? {}
      : { providerType: requireProviderForModel(detail.agent.baseModel) }),
  });
  const matchedRefs: string[] = [];
  const unmatchedRefs: string[] = [];
  for (const match of matches) {
    if (match.matchState === 'unmatched') {
      unmatchedRefs.push(getShareablePluginRefKey(match.ref));
      continue;
    }
    matchedRefs.push(match.catalogKey);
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
  if (purpose === 'install' && unmatchedRefs.length > 0) {
    throw new Error(
      `Shared Agent references unavailable skill or plugin "${unmatchedRefs[0]}". Check the source and try again.`,
    );
  }
  return { selections, matchedRefs, unmatchedRefs };
}

export async function importSharedAgentForOrganization(
  detail: SharedAgentDetail,
): Promise<ImportSharedAgentResponse> {
  try {
    return await getDaemonAgentSharingRoute().importOrganizationAgent({
      detail,
    });
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

export async function updateOrganizationAgentFromShare(
  agentId: string,
  detail: SharedAgentDetail,
): Promise<boolean> {
  try {
    const result = await getDaemonAgentSharingRoute().updateOrganizationCopy({
      agentId,
      detail,
    });
    return result.updated;
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

export async function publishOrganizationAgentChanges(): Promise<void> {
  await refreshAfterAgentMutation(getMainWindow);
}

async function resolveAgentPackageMcpRefs(
  packageSummary: SharedAgentDetail['package'],
): Promise<Array<{ serverId: string; configId: string }>> {
  if (!packageSummary) return [];
  const refs = new Map<string, { serverId: string; configId: string }>();
  const lookups = mcpServerStatusLookups();
  for (const requirement of packageSummary.environmentRequirements) {
    if (requirement.kind !== 'mcp') continue;
    const status =
      (await lookups.byCatalogId(requirement.displayName)) ??
      (await lookups.byName(requirement.displayName));
    const config = status?.configs[0];
    if (!status || !config) continue;
    refs.set(`${status.serverId}/${config.configId}`, {
      serverId: status.serverId,
      configId: config.configId,
    });
  }
  return Array.from(refs.values());
}

async function probeAgentPackageRequirementsForDaemon(
  requirements: readonly CoreAgentPackageEnvironmentRequirement[],
): Promise<CoreAgentPackageRequirementAvailability[]> {
  const probe = batchedRequirementProbe(probePipelinePackageRequirement);
  return Promise.all(
    requirements.map(async (requirement) => {
      const probed = await probe(requirement);
      return {
        id: requirement.id,
        status: probed.status,
        ...(probed.detail !== undefined ? { detail: probed.detail } : {}),
      };
    }),
  );
}

function validatedPublicAgent(request: unknown): SharedAgentDocument {
  const value: unknown =
    typeof request === 'object' && request !== null && 'agent' in request
      ? request.agent
      : undefined;
  const validation = validateSharedAgentDocument(value);
  if (!validation.ok) throw new Error(validation.error);
  const { document } = validation;
  return document.plugins.some((ref) => 'revision' in ref)
    ? {
        ...document,
        plugins: document.plugins.map((ref) =>
          'revision' in ref ? normalizeShareablePluginRef(ref) : ref,
        ),
      }
    : document;
}

function validatePublicAgentProvenance(request: {
  externalId: string;
  contentHash: string;
}): void {
  validateId(request.externalId, 'public Agent share id');
  if (typeof request.contentHash !== 'string' || !request.contentHash.trim()) {
    throw new Error('Invalid public Agent content hash');
  }
}

export async function saveAgentForWindow(
  request: SaveAgentModelRequest,
  getWindow: () => BrowserWindow | null,
): Promise<AgentModelDefinition> {
  validateSaveAgentRequest(request);
  const owner = agentAnswerOwner();
  const agent = await saveAgentModel(request);
  await refreshAfterAgentMutation(getWindow);
  return agentAnswerFor(owner, agent);
}

export async function deleteAgentForWindow(
  request: DeleteAgentModelRequest,
  getWindow: () => BrowserWindow | null,
  assertCanRemove?: () => void,
): Promise<boolean> {
  validateAgentModelId(request.id, 'agent id');
  const changed = await deleteAgentModel(
    request.id,
    request.importedShare,
    undefined,
    assertCanRemove,
  );
  if (changed) await refreshAfterAgentMutation(getWindow);
  return changed;
}

export async function importSharedAgentForWindow(
  request: ImportSharedAgentRequest,
  getWindow: () => BrowserWindow | null,
): Promise<ImportSharedAgentResponse> {
  validateId(request.agentId, 'shared agent id');
  const owner = agentAnswerOwner();
  try {
    const response = await getDaemonAgentSharingRoute().importShared(request);
    await refreshAfterAgentMutation(getWindow);
    return agentAnswerFor(owner, response);
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

export async function deleteSharedAgentForWindow(
  request: DeleteSharedAgentRequest,
  getWindow: () => BrowserWindow | null,
  assertCanRemove?: () => void,
): Promise<void> {
  validateId(request.agentId, 'shared agent id');
  try {
    const { clearedCount } = await getDaemonAgentSharingRoute().delete(
      { agentId: request.agentId },
      undefined,
      assertCanRemove,
    );
    const dropped = refuseSharedAgent(request.agentId);
    if (dropped || clearedCount > 0) {
      await refreshAfterAgentMutation(getWindow);
    }
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

export async function publishAgentPublicShareForWindow(
  agentId: string,
): Promise<SharedAgentPublicShareInfo> {
  validateId(agentId, 'shared agent id');
  try {
    const { publicShare } =
      await getDaemonAgentSharingRoute().publishPublicShare({ agentId });
    return publicShare;
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

export async function revokeAgentPublicShareForWindow(
  agentId: string,
): Promise<void> {
  validateId(agentId, 'shared agent id');
  try {
    await getDaemonAgentSharingRoute().revokePublicShare({ agentId });
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

let unsubscribeAgentDefinitionEvents: (() => void) | undefined;

export function registerAgentModelHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  unsubscribeAgentDefinitionEvents?.();
  unsubscribeAgentDefinitionEvents =
    getDaemonAgentDefinitionsRoute().subscribeEvents((event) => {
      const removed =
        event.reason === 'deleted' || event.reason === 'uninstalled_public';
      if (removed && event.agentId !== null) dropRemovedAgent(event.agentId);
      void refreshAfterAgentMutation(getWindow).catch((error: unknown) => {
        logMainProcessWarn('[agents] refresh after an Agent change failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        broadcastModelRegistryUpdated();
      });
    });

  getWorkspaceContextService().subscribe(() => {
    noteAgentAccount();
    invalidateAgentCatalogCompatibility();
    if (!agentResourceContextEnabled()) return;
    broadcastModelRegistryUpdated();
    const win = getWindow();
    if (win && !win.isDestroyed())
      sendToWebContents(win.webContents, IPC_CHANNELS.agentsChanged);
    void refreshAfterAgentMutation(getWindow).catch(() => {
      broadcastModelRegistryUpdated();
    });
  });
  registerIpcHandler(IPC_CHANNELS.agentsList, async () => ({
    agents: await listAgentModels(),
  }));

  registerIpcHandler(IPC_CHANNELS.agentsGet, (_event, id: string) => {
    validateAgentModelId(id, 'agent id');
    return getAgentModel(id);
  });

  registerIpcHandler(
    IPC_CHANNELS.agentsSave,
    (_event, request: SaveAgentModelRequest) =>
      saveAgentForWindow(request, getWindow),
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsDelete,
    async (event, request: DeleteAgentModelRequest) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      await deleteAgentForWindow(request, getWindow, assertCanRemove);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsImportShared,
    (_event, request: ImportSharedAgentRequest) =>
      importSharedAgentForWindow(request, getWindow),
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsImportReadiness,
    async (_event, agentId: string) => {
      validateId(agentId, 'shared agent id');
      await assertAgentsSupported();
      const agent = await getSharedAgent(agentId);
      const refs = await resolveAgentShareableRefs(
        agent.agent.plugins,
        agent,
        'preview',
      );
      const requirementProbes = agent.package
        ? await probeAgentPackageRequirementsForDaemon(
            agent.package.environmentRequirements,
          )
        : undefined;
      try {
        return await getDaemonAgentDefinitionsRoute().importReadiness({
          agentId,
          sharedAgent: agent,
          matchedRefs: refs.matchedRefs,
          unmatchedRefs: refs.unmatchedRefs,
          ...(requirementProbes !== undefined ? { requirementProbes } : {}),
        });
      } catch (error) {
        unwrapAgentDefinitionsError(error);
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsPackageAnalyze,
    async (_event, request: AnalyzeAgentCapabilityPackageRequest) => {
      validateAgentModelId(request.agentModelId, 'agent id');
      try {
        const { summary } =
          await getDaemonAgentSharingRoute().analyzePackage(request);
        return summary;
      } catch (error) {
        unwrapAgentSharingError(error);
      }
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentsPackageCancelAnalysis,
    async (_event, analysisId: string) => {
      try {
        await getDaemonAgentSharingRoute().cancelPackageAnalysis({
          analysisId,
        });
      } catch (error) {
        unwrapAgentSharingError(error);
      }
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentsPackageCommit,
    async (event, request: CommitAgentCapabilityPackageRequest) => {
      try {
        return await getDaemonAgentSharingRoute().commitPackage(
          request,
          undefined,
          () => BrowserWindow.fromWebContents(event.sender),
        );
      } catch (error) {
        return {
          ok: false,
          failure: shareFailureFromError(error, 'prepare', {
            writeSent: false,
          }),
        };
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsDetectPublic,
    async (_event, request: DetectPublicAgentRequest) => {
      validatePublicAgentProvenance(request);
      const agent = validatedPublicAgent(request);
      const selections = await localSelectionsFromShareableRefs(agent.plugins, {
        agent,
      });
      try {
        const result = await getDaemonAgentDefinitionsRoute().detectPublic({
          agent,
          externalId: request.externalId,
          contentHash: request.contentHash,
          ...(request.package !== undefined
            ? { package: request.package }
            : {}),
          resolvedPluginSelections: selections,
          resourceContextEnabled: agentResourceContextEnabled(),
        });
        return result.agent;
      } catch (error) {
        unwrapAgentDefinitionsError(error);
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsPublicImportReadiness,
    async (_event, request: DetectPublicAgentRequest) => {
      validatePublicAgentProvenance(request);
      const agent = validatedPublicAgent(request);
      const requirementProbes = request.package
        ? await probeAgentPackageRequirementsForDaemon(
            request.package.environmentRequirements,
          )
        : undefined;
      try {
        return await getDaemonAgentDefinitionsRoute().publicImportReadiness({
          agent,
          externalId: request.externalId,
          contentHash: request.contentHash,
          ...(request.package !== undefined
            ? { package: request.package }
            : {}),
          ...(requirementProbes !== undefined ? { requirementProbes } : {}),
        });
      } catch (error) {
        unwrapAgentDefinitionsError(error);
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsImportPublic,
    async (_event, request: ImportPublicAgentRequest) => {
      validatePublicAgentProvenance(request);
      const owner = agentAnswerOwner();
      const agent = validatedPublicAgent(request);
      const mcpServerRefs =
        request.installMissing && request.package
          ? await resolveAgentPackageMcpRefs(request.package)
          : undefined;
      const { selections: portableSelections } =
        await resolveAgentShareableRefs(
          await pinnedPublicAgentPlugins(
            request.externalId,
            request.contentHash,
            agent,
          ),
          { agent },
          request.installMissing === true ? 'install' : 'select',
        );
      const selections = {
        ...portableSelections,
        ...(mcpServerRefs !== undefined ? { mcpServerRefs } : {}),
      };
      const resourceContextEnabled = agentResourceContextEnabled();
      if (request.installMissing && request.package) {
        let alreadyInstalled: AgentModelDefinition | null;
        try {
          alreadyInstalled = (
            await getDaemonAgentDefinitionsRoute().detectPublic({
              agent,
              externalId: request.externalId,
              contentHash: request.contentHash,
              package: request.package,
              resolvedPluginSelections: selections,
              resourceContextEnabled,
            })
          ).agent;
        } catch (error) {
          unwrapAgentDefinitionsError(error);
        }
        if (alreadyInstalled) {
          registerPublicAgentImport(alreadyInstalled);
          return agentAnswerFor(owner, alreadyInstalled);
        }
      }
      const packageDownload =
        request.installMissing && request.package
          ? await getPublicAgentPackage(
              request.externalId,
              request.package.digest,
            )
          : undefined;
      assertBaseModel(agent.baseModel);
      let importResult: Awaited<
        ReturnType<
          ReturnType<typeof getDaemonAgentDefinitionsRoute>['importPublic']
        >
      >;
      try {
        importResult = await getDaemonAgentDefinitionsRoute().importPublic({
          agent,
          externalId: request.externalId,
          contentHash: request.contentHash,
          ...(request.package !== undefined
            ? { package: request.package }
            : {}),
          ...(request.installMissing !== undefined
            ? { installMissing: request.installMissing }
            : {}),
          resolvedPluginSelections: selections,
          resourceContextEnabled,
        });
      } catch (error) {
        unwrapAgentDefinitionsError(error);
      }
      if (importResult.alreadyInstalled) {
        registerPublicAgentImport(importResult.agent);
        return agentAnswerFor(owner, importResult.agent);
      }
      let imported = importResult.agent;
      const existing = importResult.existingBeforeImport;
      registerPublicAgentImport(imported);
      if (request.installMissing && request.package && packageDownload) {
        const packageSummary = request.package;
        await installSubjectCapabilityPackage({
          owner: { kind: 'agent', localId: imported.id },
          originExternalId: request.externalId,
          packageRef: {
            version: packageSummary.version,
            digest: packageSummary.digest,
          },
          download: packageDownload,
          fetchBlob: (sha256) =>
            getPublicAgentPackageBlob(
              request.externalId,
              packageSummary.digest,
              sha256,
            ),
          finalizeInstall: async (installed) => {
            const skillRefs = new Map(
              imported.pluginSelections.skillRefs.map((ref) => [
                `${ref.sourceId}/${ref.skillName}`,
                ref,
              ]),
            );
            for (const skill of installed.installedSkills) {
              skillRefs.set(`custom:app/${skill.localName}`, {
                sourceId: 'custom:app',
                skillName: skill.localName,
              });
            }
            imported = await saveAgentModel(
              {
                id: imported.id,
                name: imported.name,
                baseModel: imported.baseModel,
                instructions: imported.instructions,
                pluginSelections: {
                  ...imported.pluginSelections,
                  skillRefs: Array.from(skillRefs.values()),
                },
              },
              imported.importedContentHash,
            );
            return imported.contentHash;
          },
          rollbackFinalization: async () => {
            if (!existing) {
              await deleteAgentModel(
                imported.id,
                undefined,
                imported.contentHash ?? '',
              );
              return;
            }
            imported = await saveAgentModel(
              {
                id: existing.id,
                name: existing.name,
                baseModel: existing.baseModel,
                instructions: existing.instructions,
                pluginSelections: existing.pluginSelections,
              },
              imported.importedContentHash,
            );
          },
        });
      }
      await refreshAfterAgentMutation(getWindow);
      return agentAnswerFor(owner, imported);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsUninstallPublic,
    async (event, request: UninstallPublicAgentRequest) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      validateAgentModelId(request.agentId, 'agent id');
      validatePublicAgentProvenance(request);
      const changed = await uninstallPublicAgent(
        request.agentId,
        request.externalId,
        request.contentHash,
        assertCanRemove,
      );
      if (changed) await refreshAfterAgentMutation(getWindow);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsSharedList,
    async (_event, request: ListSharedAgentsRequest) => {
      try {
        return await getDaemonAgentSharingRoute().list(request);
      } catch (error) {
        unwrapAgentSharingError(error);
      }
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentsSharedGet,
    async (_event, id: string) => {
      validateId(id, 'shared agent id');
      return getSharedAgent(id);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentsSharedCreate,
    async (
      _event,
      request: CreateSharedAgentRequest,
    ): Promise<ShareOperationResult<SharedAgentDetail>> => {
      let result: ShareOperationResult<SharedAgentDetail>;
      try {
        result = await getDaemonAgentSharingRoute().create(request);
      } catch (error) {
        return {
          ok: false,
          failure: shareFailureFromError(error, 'publish', {
            writeSent: !isDefinitelyPreWriteAgentSharingError(error),
          }),
        };
      }
      if (result.ok) {
        const refreshed = await refreshAfterAgentMutation(getWindow);
        if (!refreshed.ok) {
          return {
            ok: false,
            failure: shareFailureFromError(refreshed.error, 'finish', {
              writeSent: true,
            }),
          };
        }
      }
      return result;
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentsSharedUpdate,
    async (
      _event,
      request: UpdateSharedAgentRequest,
    ): Promise<ShareOperationResult<SharedAgentDetail>> => {
      validateId(request.agentId, 'shared agent id');
      let result: ShareOperationResult<SharedAgentDetail>;
      try {
        result = await getDaemonAgentSharingRoute().update(request);
      } catch (error) {
        return {
          ok: false,
          failure: shareFailureFromError(error, 'publish', {
            writeSent: !isDefinitelyPreWriteAgentSharingError(error),
          }),
        };
      }
      if (result.ok) {
        const refreshed = await refreshAfterAgentMutation(getWindow);
        if (!refreshed.ok) {
          return {
            ok: false,
            failure: shareFailureFromError(refreshed.error, 'finish', {
              writeSent: true,
            }),
          };
        }
      }
      return result;
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentsSharedDelete,
    async (event, request: DeleteSharedAgentRequest) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      await deleteSharedAgentForWindow(request, getWindow, assertCanRemove);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.agentsPublicSharePublish,
    (_event, agentId: string) => publishAgentPublicShareForWindow(agentId),
  );
  registerIpcHandler(
    IPC_CHANNELS.agentsPublicShareRevoke,
    async (_event, agentId: string) => {
      await revokeAgentPublicShareForWindow(agentId);
    },
  );
}
