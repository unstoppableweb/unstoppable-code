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
import { registerIpcHandler } from './register';
import { validateAgentModelId, validateId } from '../lib/validation';
import { refreshAgentModelsFromStore } from '../lib/agent-models';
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

async function refreshAfterAgentMutation(
  getWindow: () => BrowserWindow | null,
): Promise<void> {
  invalidateAgentCatalogCompatibility();
  await refreshAgentModelsFromStore();
  const win = getWindow();
  if (win && !win.isDestroyed()) {
    sendToWebContents(win.webContents, IPC_CHANNELS.agentsChanged);
  }
  broadcastModelRegistryUpdated();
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
  // Only `agents:detect-public` asks (CAN-10090): a plugin missing here is an
  // expected answer, not a defect. It still rejects, so the landing keeps
  // treating the preset as possibly installed elsewhere and never
  // auto-installs; the fixed text names no plugin.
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

/**
 * Matches (and with `install`, installs) a shared Agent's refs. Only the
 * public import passes pinned refs, read by main itself (CAN-10044 P4).
 */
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
    // An inheriting Agent's provider is unknown until a chat starts.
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

/**
 * Imports an organization's shared Agent for the organization capabilities
 * layer (CAN-6237, phase 10a): persisted through core-daemon's single
 * `AgentDefinitionsStore` with no missing installs. It only saves the copy:
 * the layer records the copy first and then publishes it
 * (`publishOrganizationAgentChanges`), so a publication that fails never
 * hides a copy it made.
 */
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

/**
 * Updates the Agent copy the organization capabilities layer made for
 * `detail` in place when the share changed (CAN-6237, phase 10a), with the
 * share's skills and plugins resolved as an import resolves them. True when
 * the copy was updated; false when it can't be (gone, changed by the person,
 * or the share unchanged), and the layer imports as usual. Like the import,
 * it only saves: the layer publishes the change.
 */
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

/**
 * Publishes Agent copies the organization capabilities layer added or
 * removed (CAN-6237, phase 10a), as every Agent change is: the registry is
 * read again, the main window is told, and the model registry update is
 * broadcast, so the pickers offer exactly the copies on this computer.
 */
export function publishOrganizationAgentChanges(): Promise<void> {
  return refreshAfterAgentMutation(getMainWindow);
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
  // CAN-10044 S1: a pin is read only from a source main checks itself, never
  // from a document the renderer sends.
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

/** The window's agent save, which App Advisor's agents.create and .update share (CAN-6002). */
export async function saveAgentForWindow(
  request: SaveAgentModelRequest,
  getWindow: () => BrowserWindow | null,
): Promise<AgentModelDefinition> {
  validateSaveAgentRequest(request);
  const agent = await saveAgentModel(request);
  await refreshAfterAgentMutation(getWindow);
  return agent;
}

/**
 * The window's agent delete, which App Advisor's agents.delete shares
 * (CAN-6002): the store refuses what it refuses for the window. Answers
 * whether an agent was removed.
 */
export async function deleteAgentForWindow(
  request: DeleteAgentModelRequest,
  getWindow: () => BrowserWindow | null,
): Promise<boolean> {
  validateAgentModelId(request.id, 'agent id');
  const changed =
    request.importedShare === undefined
      ? await deleteAgentModel(request.id)
      : await deleteAgentModel(request.id, request.importedShare);
  if (changed) await refreshAfterAgentMutation(getWindow);
  return changed;
}

/** The window's shared agent import, which App Advisor's agents.import_shared shares (CAN-6003, CAN-9909). */
export async function importSharedAgentForWindow(
  request: ImportSharedAgentRequest,
  getWindow: () => BrowserWindow | null,
): Promise<ImportSharedAgentResponse> {
  validateId(request.agentId, 'shared agent id');
  try {
    const response = await getDaemonAgentSharingRoute().importShared(request);
    await refreshAfterAgentMutation(getWindow);
    return response;
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

/** The window's shared agent delete, which App Advisor's agents.delete_shared shares (CAN-6003, CAN-9909). */
export async function deleteSharedAgentForWindow(
  request: DeleteSharedAgentRequest,
  getWindow: () => BrowserWindow | null,
): Promise<void> {
  validateId(request.agentId, 'shared agent id');
  try {
    const { clearedCount } = await getDaemonAgentSharingRoute().delete({
      agentId: request.agentId,
    });
    if (clearedCount > 0) {
      await refreshAfterAgentMutation(getWindow);
    }
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

/** The window's public agent link publish (CAN-6003, CAN-9909). */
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

/** The window's public agent link revoke (CAN-6003, CAN-9909). */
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
  // Follow `core.agentDefinitions.events` from core-daemon so changes from
  // any caller refresh the model registry and notify renderer windows.
  // Registration is idempotent: a second call replaces the subscription.
  unsubscribeAgentDefinitionEvents?.();
  unsubscribeAgentDefinitionEvents =
    getDaemonAgentDefinitionsRoute().subscribeEvents(() => {
      void refreshAfterAgentMutation(getWindow).catch((error: unknown) => {
        logMainProcessWarn('[agents] refresh after an Agent change failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        broadcastModelRegistryUpdated();
      });
    });

  getWorkspaceContextService().subscribe(() => {
    invalidateAgentCatalogCompatibility();
    if (!agentResourceContextEnabled()) return;
    // Clear the old projection immediately; asynchronous hydration is fenced.
    broadcastModelRegistryUpdated();
    const win = getWindow();
    if (win && !win.isDestroyed())
      sendToWebContents(win.webContents, IPC_CHANNELS.agentsChanged);
    void refreshAfterAgentMutation(getWindow).catch(() => {
      // A changed account/context invalidates the synchronous projection too.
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
    async (_event, request: DeleteAgentModelRequest) => {
      await deleteAgentForWindow(request, getWindow);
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
      const agent = validatedPublicAgent(request);
      // Before any plugin install, so a refused MCP read writes nothing.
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
          return alreadyInstalled;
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
        return importResult.agent;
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
      return imported;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.agentsUninstallPublic,
    async (_event, request: UninstallPublicAgentRequest) => {
      validateAgentModelId(request.agentId, 'agent id');
      validatePublicAgentProvenance(request);
      const changed = await uninstallPublicAgent(
        request.agentId,
        request.externalId,
        request.contentHash,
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
      try {
        const { agent } = await getDaemonAgentSharingRoute().get({
          agentId: id,
        });
        return agent;
      } catch (error) {
        unwrapAgentSharingError(error);
      }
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
        try {
          await refreshAfterAgentMutation(getWindow);
        } catch (error) {
          return {
            ok: false,
            failure: shareFailureFromError(error, 'finish', {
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
        try {
          await refreshAfterAgentMutation(getWindow);
        } catch (error) {
          return {
            ok: false,
            failure: shareFailureFromError(error, 'finish', {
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
    async (_event, request: DeleteSharedAgentRequest) => {
      await deleteSharedAgentForWindow(request, getWindow);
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
