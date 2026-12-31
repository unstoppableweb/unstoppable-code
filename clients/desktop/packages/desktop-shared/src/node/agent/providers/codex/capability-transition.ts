import { applyCodexMultiAgentConfig } from '@canopy/execution-engine/lib/codex-multi-agent';
import { getAppAdvisorLedgerToolNames } from '@canopy/desktop-shared/lib/app-advisor-tools';
import { randomUUID } from 'node:crypto';
import { BRAND } from '@canopy/brand/current';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import type {
  ApprovalMode,
  AssistantMode,
  ChatModel,
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/desktop-shared/types';
import { isOllamaServerUnavailableError } from '@canopy/desktop-shared/types';
import {
  codexApprovalPolicyFor,
  codexCanopyPermissionProfiles,
  codexDefaultPermissionsFor,
  codexThreadSandboxFields,
} from './approval-policy';
import {
  createCodexCapabilitySnapshotId,
  loadCodexThreadSeedItemsWithLoadCount,
  type CodexThreadHandle,
} from '@canopy/execution-engine/node/codex-runtime';
import { CODEX_PROJECT_DOC_THREAD_CONFIG } from '@canopy/execution-engine/node/codex-runtime/thread-config';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { codexProviderHostPort } from '@canopy/core-runtime/node/agent/providers/codex';
import { chatSurfaceUsesGlobalPluginDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { resolveCodexMockAppServerOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import { chatAddressPrompt } from '@canopy/desktop-shared/lib/chat-address-prompt';
import { APP_ADVISOR_BOT_ID } from '@canopy/desktop-shared/lib/bot-discovery';
import { loadPersistedCodexFallbackSeedItems } from './transcript-seed';
import { acquireCodexWorkerRuntime } from './codex-worker-runtime';
import { getDesktopCodexCapabilityStore } from './capability-store';
import {
  type CodexReasoningProviderType,
  isGatewayOnlyModel,
  isGatewayReasoningRouteFamily,
  resolveCodexReasoningRouteFamily,
  resolveGatewayToolSchemaProfile,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { buildCodexSessionDynamicToolSpecs } from './session-dynamic-tools';

function appendMcpDiscoveryInstructions(
  developerInstructions: string,
  mcpServers: Record<string, unknown>,
): string {
  const serverIds = Object.keys(mcpServers).sort();
  if (serverIds.length === 0) return developerInstructions;
  return [
    developerInstructions,
    '',
    'Selected plugin MCP servers configured for this chat:',
    ...serverIds.map((serverId) => `- ${serverId}`),
    '',
    'MCP resource and resource-template listings are not complete server inventories: tool-only plugin MCP servers do not appear in them. Use Codex tool search before concluding that a selected server is unavailable.',
  ].join('\n');
}

function withCanopyPermissionProfiles<T extends Record<string, unknown>>(
  config: T,
  approvalMode: ApprovalMode,
): T {
  const profiles = codexCanopyPermissionProfiles();
  if (!profiles) return config;
  const defaultPermissions = codexDefaultPermissionsFor(approvalMode);
  return {
    ...config,
    permissions: profiles,
    ...(defaultPermissions ? { default_permissions: defaultPermissions } : {}),
  };
}

export interface CodexCapabilityTransition {
  handle: CodexThreadHandle;
  snapshotId: string;
  releaseRoutes(): Promise<void>;
}

export async function materializeCodexCapabilityTransition(input: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  sourceThreadId: string;
  pluginSelections: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  selectedRepoId?: string;
  model?: ChatModel;
  multiAgentEnabled?: boolean;
  maxConcurrentSubagents?: number | null;
  localMemoryEnabled: boolean;
  assistantMode?: AssistantMode;
  codeGraphToolsAdvertised?: boolean;
  interfaceTools?: readonly InterfaceToolName[];
  approvalMode?: ApprovalMode;
  aiCreditsRouted?: boolean;
  providerType?: CodexReasoningProviderType;
}): Promise<CodexCapabilityTransition> {
  const host = codexProviderHostPort();
  const service = acquireCodexWorkerRuntime();
  const routeOwnerId = `capability-transition:${input.projectId}/${input.worktreeId}/${input.chatId}:${randomUUID()}`;
  const releaseRoutes = async (): Promise<void> => {
    await service.revokeStdioMcpRoutes(routeOwnerId);
    host.approvalsAndMcp
      .getMcpHttpProxyService()
      .unregisterRoutesForSession(routeOwnerId);
  };
  let handle: CodexThreadHandle | undefined;
  try {
    const pluginContext = await host.plugins.resolveEffectiveChatPluginContext(
      input.pluginSelections,
      input,
      chatSurfaceUsesGlobalPluginDefaults(input.projectId)
        ? { chatTombstones: input.disabledGlobalPluginSelections }
        : false,
    );
    const effectiveSelections = pluginContext.selections;
    const resolved = await host.plugins.resolvePlugins(
      effectiveSelections,
      input.projectId,
      input.worktreeId,
      input.chatId,
      {
        purpose: 'codex-session',
        installExternalPlugins: true,
        enableHttpMcpProxy: true,
        mcpHttpProxyService: host.approvalsAndMcp.getMcpHttpProxyService(),
        mcpStdioBroker: service,
        sessionId: routeOwnerId,
        ...(pluginContext.preferences
          ? { preferences: pluginContext.preferences }
          : {}),
      },
    );
    const cowork = host.workspaceAndChat.isCoworkWorkspace(input.projectId);
    const sourceLease = await getDesktopCodexCapabilityStore().readLease(
      input.sourceThreadId,
    );
    const gatewayRoutedFamily = resolveCodexReasoningRouteFamily(
      input.model,
      true,
      input.providerType,
    );
    const aiCreditsRouted =
      input.aiCreditsRouted ??
      (isGatewayOnlyModel(input.model) ||
        (isGatewayReasoningRouteFamily(sourceLease?.reasoningRouteFamily) &&
          gatewayRoutedFamily === sourceLease?.reasoningRouteFamily));
    const toolSchemaProfile = resolveGatewayToolSchemaProfile(
      input.model,
      aiCreditsRouted,
    );
    const reasoningRouteFamily = resolveCodexReasoningRouteFamily(
      input.model,
      aiCreditsRouted,
      input.providerType,
    );
    const includeChatVisuals = host.workspaceAndChat.chatVisualsEligible({
      providerType: input.providerType ?? 'codex',
      surface: cowork ? 'codex-cowork' : 'codex-worktree',
      assistantMode: input.assistantMode,
    });
    const ledgerTarget = {
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      chatId: input.chatId,
      ...(input.assistantMode ? { assistantMode: input.assistantMode } : {}),
    };
    const ledgerScope =
      await host.tools.resolveLedgerToolExposure(ledgerTarget);
    const dynamicTools = buildCodexSessionDynamicToolSpecs({
      assistantMode: input.assistantMode,
      workspaceMode: cowork ? 'cowork' : 'worktree',
      includeChatVisuals,
      includeCodeGraph:
        input.codeGraphToolsAdvertised ??
        (!cowork &&
          host.workspaceAndChat.isCodeGraphAvailableForWorkspace(
            input.projectId,
          )),
      includeLedger: ledgerScope !== null,
      includeAppAdvisorMemory:
        input.assistantMode === 'app-advisor' &&
        host.workspaceAndChat.botChatSessionHasMemoryTools({
          projectId: input.projectId,
          chatId: input.chatId,
        }),
      includeAppAdvisorDecision:
        input.assistantMode === 'app-advisor' &&
        host.workspaceAndChat.botChatSessionHasDecisionTool?.({
          projectId: input.projectId,
          chatId: input.chatId,
        }) === true,
      includeAppAdvisorWork:
        input.assistantMode === 'app-advisor' &&
        host.workspaceAndChat.botChatSessionHasWorkTools?.({
          projectId: input.projectId,
          chatId: input.chatId,
        }) === true,
      interfaceTools: input.interfaceTools ?? [],
      toolSchemaProfile,
      scope: { projectId: input.projectId, worktreeId: input.worktreeId },
    });
    const snapshotId = createCodexCapabilitySnapshotId({
      roots: resolved.selectedCapabilityRoots,
      mcpServers: resolved.codexMcpServers,
      mcpAuthorityIds: host.approvalsAndMcp
        .getMcpHttpProxyService()
        .getCodexCapabilityAuthorityIds(resolved.codexMcpServers),
      dynamicTools,
      toolSchemaProfile,
    });
    const fallbackItems = await loadPersistedCodexFallbackSeedItems(input);
    const { codexHome } = await service.getCanonicalState();
    const { items, loadedItemCount } =
      await loadCodexThreadSeedItemsWithLoadCount({
        codexHome,
        threadId: input.sourceThreadId,
        fallbackItems,
        targetRouteFamily: reasoningRouteFamily,
        sourceRouteFamily: sourceLease?.reasoningRouteFamily,
      });
    if (loadedItemCount === 0) {
      throw new Error('Cannot update Codex capabilities without chat history');
    }
    await host.workspaceAndChat.guardBotEntry(input.projectId);
    const cwd = host.workspaceAndChat.resolveWorktreeCwd(
      input.projectId,
      input.worktreeId,
      input.selectedRepoId,
    );
    const memoryPolicy =
      await host.workspaceAndChat.resolveLocalMemoryPolicy(input);
    const injectedToolBody = cowork
      ? host.workspaceAndChat.buildCoworkDispatchSystemPromptAppend(
          'codex',
          input.localMemoryEnabled,
          memoryPolicy.kind === 'scoped' && memoryPolicy.privateMemory,
          includeChatVisuals,
        )
      : host.tools.buildWorktreeInjectedToolPrompt(
          'codex',
          true,
          true,
          includeChatVisuals,
        );
    const injectedToolInstructions = `${injectedToolBody}\n\n${chatAddressPrompt(
      input.assistantMode === 'app-advisor'
        ? {
            botId: APP_ADVISOR_BOT_ID,
            taskId: input.worktreeId,
            chatId: input.chatId,
          }
        : {
            projectId: host.workspaceAndChat.resolveCoworkWorkspaceId(
              input.projectId,
            ),
            taskId: input.worktreeId,
            chatId: input.chatId,
          },
    )}`;
    const baseInstructions =
      ledgerScope === null
        ? injectedToolInstructions
        : `${injectedToolInstructions}\n\n${host.tools.ledgerToolPromptFor({
            target: ledgerTarget,
            scope: ledgerScope,
            harness: 'codex',
            ...(input.assistantMode === 'app-advisor'
              ? { toolNames: getAppAdvisorLedgerToolNames('codex') }
              : {}),
            ...(input.selectedRepoId
              ? { selectedRepoId: input.selectedRepoId }
              : {}),
          })}`;
    const ollamaInvocation =
      input.providerType === 'ollama'
        ? await host.ollama
            .resolveCodexCompatibleOllamaInvocation(input.model, {
              assertInstalled: true,
            })
            .catch((error: unknown) => {
              const cause =
                error instanceof Error ? error : new Error(String(error));
              if (!isOllamaServerUnavailableError(cause)) {
                throw cause;
              }
              throw new Error(
                `Start Ollama to update the tools for this chat. ${BRAND.displayName} rebuilds an Ollama chat's Codex thread through the local Ollama server. (${cause.message})`,
              );
            })
        : null;
    const runtimeModel = ollamaInvocation?.runtimeModel ?? input.model;
    const config: Record<string, JsonValue> = {
      ...CODEX_PROJECT_DOC_THREAD_CONFIG,
    };
    if (ollamaInvocation?.codexConfig) {
      Object.assign(config, ollamaInvocation.codexConfig);
    }
    if (Object.keys(resolved.codexMcpServers).length > 0) {
      config.mcp_servers = resolved.codexMcpServers;
    }
    const environmentProfile =
      host.workspaceAndChat.resolveCodexRuntimeEnvironmentProfile({
        runtime: 'agent',
        workspaceId: input.projectId,
      });
    const mock = resolveCodexMockAppServerOverride();
    const approvalMode: ApprovalMode = input.approvalMode ?? 'ask';
    handle = await service.materializeThread({
      params: {
        cwd,
        approvalPolicy: codexApprovalPolicyFor(approvalMode),
        ...codexThreadSandboxFields(approvalMode),
        ...(runtimeModel ? { model: runtimeModel } : {}),
        config: applyCodexMultiAgentConfig(
          withCanopyPermissionProfiles(config, approvalMode),
          {
            enabled: input.multiAgentEnabled,
            maxConcurrentSubagents: input.maxConcurrentSubagents,
          },
        ),
        developerInstructions: appendMcpDiscoveryInstructions(
          baseInstructions,
          resolved.codexMcpServers,
        ),
        dynamicTools,
        selectedCapabilityRoots: resolved.selectedCapabilityRoots,
        experimentalRawEvents: false,
      },
      items,
      capabilitySnapshotId: snapshotId,
      reasoningRouteFamily,
      profile: {
        environment: {
          ...environmentProfile.environment,
          ...(mock?.env ?? {}),
        },
        configArgs: mock?.configArgs ?? [],
        logicalWorkspaceEnvironmentId:
          environmentProfile.logicalWorkspaceEnvironmentId,
        ...(environmentProfile.secretVersionFingerprint
          ? {
              secretVersionFingerprint:
                environmentProfile.secretVersionFingerprint,
            }
          : {}),
        ...(mock ? { mockProviderId: 'canopy-e2e' } : {}),
      },
    });
    return { handle, snapshotId, releaseRoutes };
  } catch (error) {
    await handle?.delete().catch(() => {});
    await releaseRoutes();
    throw error;
  }
}
