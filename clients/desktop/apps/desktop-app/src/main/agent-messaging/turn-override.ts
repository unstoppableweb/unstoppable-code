import {
  hasLegacyAccountMcpRefs,
  withoutAccountsPickedOver,
  withoutAccountsPickedOverByAccount,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  getExecutionHarnessForModel,
  requireProviderForModel,
  resolveKnownModel,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type AgentProviderType,
  type ApprovalMode,
  type ChatModel,
  type ChatSendTurnOverride,
  type ChatTabPluginSelections,
  type ModelHarness,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import { modelDefaultsScope } from '@canopy/core-runtime/node/preferences/domain';
import { mergeAgentModelConfig } from '@canopy/execution-engine/lib/codex-speed';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type { ShareablePluginRef } from '@canopy/execution-engine/plugin-refs';
import { resolveSendModelPin } from '../agents/agent-default-model';
import {
  readApprovalPreferencesForSurface,
  resolveApprovalMode,
  surfaceForChat,
} from '../lib/approval-mode-resolution';
import { readWorkspaceApprovals } from '../lib/approvals-persistence';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { mergePluginSelections } from '../lib/plugin-selection-utils';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  freshPinAwaitsAssignments,
  resolveFreshPinHarness,
} from '../models/fresh-pin-harness';
import { requireLaneAwareDefaultSelection } from '../lib/default-model-lane-resolver';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { readWorkspaceApprovalsManifest } from '../lib/workspace-approvals-manifest';
import {
  assertOpenCodeConnectionGeneration,
  assertOpenCodeModelAvailable,
  getOpenCodeConnectionGeneration,
} from '../opencode/connection';
import {
  loadShareablePluginCatalog,
  resolveShareablePluginRefs,
} from '../plugins/shareable-plugin-resolution';
import type { buildExistingTabDispatchOptions } from '../services/chat-service';

export interface ChatTurnOverrideRequest {
  model?: string;
  approvalCompatibleDefault?: boolean;
  modelConfig?: AgentModelConfig;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  plugins?: ShareablePluginRef[];
  pluginSelections?: ChatTabPluginSelections;
}

export type ExistingTabDispatchOptions = Awaited<
  ReturnType<typeof buildExistingTabDispatchOptions>
>;

export async function resolveAutomationApprovalMode(
  projectId: string,
  override: ApprovalMode | undefined,
): Promise<ApprovalMode> {
  const surface = surfaceForChat(projectId);
  const [workspaceApprovals, manifestApprovals, approvalPreferences] =
    await Promise.all([
      readWorkspaceApprovals(projectId),
      readWorkspaceApprovalsManifest(projectId),
      readApprovalPreferencesForSurface(surface),
    ]);
  return resolveApprovalMode({
    tabMode: override,
    workspaceDefault: workspaceApprovals.defaultMode,
    canopyJsonDefault: manifestApprovals.defaultMode,
    surface,
    defaults: approvalPreferences.defaults,
  });
}

async function withoutAccountsPickedOverCanonically(
  defaults: ChatTabPluginSelections | undefined,
  direct: ChatTabPluginSelections,
): Promise<ChatTabPluginSelections | undefined> {
  const { loadAccountMcpRefConnections } =
    await import('../mcp/account-catalog');
  const connections = await loadAccountMcpRefConnections();
  if (!defaults || connections === null)
    return withoutAccountsPickedOver(defaults, direct);
  return withoutAccountsPickedOverByAccount(defaults, direct, connections);
}

export async function inheritedPluginsUnderSendAs(
  defaults: ChatTabPluginSelections | undefined,
  directSelections: ChatTabPluginSelections | undefined,
): Promise<ChatTabPluginSelections | undefined> {
  if (!directSelections) return defaults;
  const direct = normalizePluginSelections(directSelections);
  return hasLegacyAccountMcpRefs(defaults) || hasLegacyAccountMcpRefs(direct)
    ? withoutAccountsPickedOverCanonically(defaults, direct)
    : withoutAccountsPickedOver(defaults, direct);
}

export async function resolveAutomationPromptPlugins(
  defaults: ChatTabPluginSelections | undefined,
  plugins: ShareablePluginRef[] | undefined,
  directSelections: ChatTabPluginSelections | undefined,
): Promise<ChatTabPluginSelections | undefined> {
  const direct = directSelections
    ? normalizePluginSelections(directSelections)
    : undefined;
  const baseSelections = direct
    ? mergePluginSelections(
        await inheritedPluginsUnderSendAs(defaults, direct),
        direct,
      )
    : defaults;
  if (!plugins || plugins.length === 0) {
    return baseSelections;
  }

  const catalog = await loadShareablePluginCatalog();
  const matches = resolveShareablePluginRefs(plugins, catalog);
  const extras: ChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
    mcpHttpAuthPreferences: [],
  };

  for (const match of matches) {
    if (match.matchState !== 'matched') {
      continue;
    }
    if (match.selection.kind === 'skill') {
      extras.skillRefs.push({
        sourceId: match.selection.sourceId,
        skillName: match.selection.skillName,
      });
    } else {
      extras.pluginRefs.push({
        marketplaceId: match.selection.marketplaceId,
        pluginName: match.selection.pluginName,
      });
    }
  }

  return mergePluginSelections(baseSelections, extras);
}

export function selectedTurnHarness(
  tab: ExistingTabDispatchOptions,
  model: ChatModel | undefined,
  harness: ModelHarness | undefined,
): ModelHarness | AgentProviderType | undefined {
  const selectedModel = model ?? tab.model;
  return (
    harness ??
    tab.executionHarness ??
    (selectedModel ? getExecutionHarnessForModel(selectedModel) : undefined) ??
    tab.providerType
  );
}

export function withPromptPluginSelections(
  override: ChatSendTurnOverride,
  tab: ExistingTabDispatchOptions,
  promptPluginSelections: ChatTabPluginSelections | undefined,
): ChatSendTurnOverride {
  if (!promptPluginSelections) return override;
  const pluginSelections = mergePluginSelections(
    override.pluginSelections ?? tab.pluginSelections,
    promptPluginSelections,
  );
  return { ...override, ...(pluginSelections ? { pluginSelections } : {}) };
}

export async function resolveChatTurnOverride(
  target: { projectId: string; worktreeId: string; chatId: string },
  tab: ExistingTabDispatchOptions,
  request: ChatTurnOverrideRequest,
  promptPluginSelections?: ChatTabPluginSelections,
): Promise<ChatSendTurnOverride> {
  let fallback: ProviderModelSelection | undefined;
  if (
    request.approvalCompatibleDefault &&
    !request.model &&
    selectedTurnHarness(tab, undefined, undefined) === 'antigravity'
  ) {
    const { isInheritedAntigravityDraft } =
      await import('../services/chat-service');
    const { tabs } = await readChatTabsFile(
      target.projectId,
      target.worktreeId,
    );
    const draft = tabs.find((entry) => entry.id === target.chatId);
    if (!draft || draft.model !== tab.model)
      throw new Error(
        'The destination chat changed before the message could be sent.',
      );
    if (isInheritedAntigravityDraft(draft)) {
      fallback = await requireLaneAwareDefaultSelection(
        await readPreferencesFile(),
        modelDefaultsScope({
          coworkProject: isCoworkWorkspace(target.projectId),
        }),
        { workspaceId: target.projectId },
        'claude',
        false,
      );
    }
  }
  const namedModel = request.model
    ? resolveKnownModel(request.model)
    : fallback?.model;
  const model =
    namedModel &&
    ((await resolveSendModelPin(target.projectId, tab.model, namedModel, {
      ...target,
      executionHarness: getExecutionHarnessForModel(namedModel),
      approvalCompatibleDefault: request.approvalCompatibleDefault,
    })) ??
      namedModel);
  if (request.model && !model)
    throw new Error('The workflow model is unavailable.');
  const tabPin =
    model !== undefined &&
    model === tab.model &&
    tab.executionHarness !== undefined &&
    freshPinAwaitsAssignments(model)
      ? {
          harness: tab.executionHarness,
          providerType: tab.providerType ?? requireProviderForModel(model),
        }
      : undefined;
  const harness = model
    ? (tabPin?.harness ??
      resolveFreshPinHarness(model, { intent: 'turn-override' }))
    : undefined;
  if (model && !harness) throw new Error('The workflow model is unsupported.');
  const selectedModel = model ?? tab.model;
  const selectedHarness = selectedTurnHarness(tab, model, harness);
  if (selectedHarness === 'cursor') {
    throw new Error(
      'Scheduled messages are not available for Cursor chats. Choose another model.',
    );
  }
  if (selectedHarness === 'opencode') {
    const opencodeGeneration = getOpenCodeConnectionGeneration();
    await assertOpenCodeModelAvailable(selectedModel);
    assertOpenCodeConnectionGeneration(opencodeGeneration);
  }
  const providerType = model
    ? (tabPin?.providerType ?? requireProviderForModel(model))
    : undefined;
  const providerChanged =
    model !== undefined &&
    (harness !== tab.executionHarness || providerType !== tab.providerType);
  const runtimeChanged =
    model !== undefined &&
    (providerChanged || (harness !== 'cursor' && model !== tab.model));
  const preferences =
    request.modelConfig || harness ? await readPreferencesFile() : undefined;
  const modelConfig = harness
    ? resolveProviderModelConfig(
        harness,
        {
          modelConfig: providerChanged
            ? (request.modelConfig ?? fallback?.modelConfig)
            : request.modelConfig
              ? mergeAgentModelConfig(tab.modelConfig, request.modelConfig)
              : tab.modelConfig,
          thinkingLevel: fallback?.thinkingLevel,
        },
        preferences?.providerModelConfigDefaults,
      )
    : request.modelConfig
      ? resolveProviderModelConfig(
          tab.executionHarness ?? tab.providerType ?? 'claude',
          {
            modelConfig: mergeAgentModelConfig(
              tab.modelConfig,
              request.modelConfig,
            ),
          },
          preferences?.providerModelConfigDefaults,
        )
      : undefined;
  const requestedPluginSelections =
    request.plugins?.length || request.pluginSelections
      ? await resolveAutomationPromptPlugins(
          tab.pluginSelections,
          request.plugins,
          request.pluginSelections,
        )
      : undefined;
  const approvalMode =
    request.approvalMode === undefined
      ? undefined
      : await resolveAutomationApprovalMode(
          target.projectId,
          request.approvalMode,
        );
  return withPromptPluginSelections(
    {
      version: 1,
      ...(runtimeChanged && providerType && harness
        ? { resetRuntime: true, providerType, executionHarness: harness }
        : {}),
      ...(model ? { model } : {}),
      ...(modelConfig ? { modelConfig } : {}),
      ...(request.planMode !== undefined ? { planMode: request.planMode } : {}),
      ...(approvalMode ? { approvalMode } : {}),
      ...(requestedPluginSelections
        ? { pluginSelections: requestedPluginSelections }
        : {}),
    },
    tab,
    promptPluginSelections,
  );
}
