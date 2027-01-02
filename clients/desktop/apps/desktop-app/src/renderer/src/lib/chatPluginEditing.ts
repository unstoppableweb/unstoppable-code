import { saveChatPluginSelections } from '@/lib/chatPluginSelectionSave';
import {
  getAgentModelSelectionId,
  isPipelineEditorChatScope,
  type ChatTabPluginSelections,
  type PluginSelectionTombstones,
} from '@canopy/desktop-shared/types';
import {
  chatInheritsProjectDefaults,
  effectiveChatPluginSelections,
  effectiveGlobalPluginSelections,
  organizationLayersFor,
  globalLayerForConnectorScope,
  inheritedPluginSelections,
  projectDefaultsForChat,
  splitChosenChatPluginSelections,
  subtractPluginSelections,
  unionPluginSelections,
  chatSurfaceUsesGlobalPluginDefaults,
  type InheritedPluginLayers,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  mergeAgentChatPluginSelections,
  stripAgentOnlyChatPluginSelections,
} from './chatPluginSelections';
import { useGlobalPluginDefaultsStore } from '@/stores/globalPluginDefaultsStore';
import { useOrganizationLayerStore } from '@/stores/organizationLayerStore';
import type { OrganizationLayerView } from '@canopy/desktop-shared/lib/organization-capabilities';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import type { useChatStore } from '@/stores/chatStore';
import {
  getProjectConnectorScope,
  getProjectPluginDefaults,
  getProjectPluginTombstones,
} from '@/stores/chat/tab-utils';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from './chat-authority';
import { queueDesktopTryItSelectionUpdate } from './tryItContinuationRunner';
import { shouldMaterializeCodexThread } from '@/components/chat/codex-thread-materialization';

type ChatState = ReturnType<typeof useChatStore.getState>;
export interface PluginChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export function inheritedDefaultLayers(layers: InheritedPluginLayers): {
  project?: ChatTabPluginSelections;
  global?: ChatTabPluginSelections;
  organization?: ChatTabPluginSelections;
} {
  const global = globalLayerForConnectorScope(
    layers.global,
    layers.connectorScope,
  );
  return {
    ...(layers.organization ? { organization: layers.organization } : {}),
    ...(layers.projectDefaults ? { project: layers.projectDefaults } : {}),
    ...(global
      ? {
          global: effectiveGlobalPluginSelections(global, [
            layers.projectTombstones,
          ]),
        }
      : {}),
  };
}

export function chatPluginEditingState(
  state: ChatState,
  target: PluginChatTarget,
): {
  tab: ChatState['worktreeChats'][string]['tabs'][number];
  global: ChatTabPluginSelections | undefined;
  projectDefaults: ChatTabPluginSelections | undefined;
  projectTombstones: PluginSelectionTombstones | undefined;
  organizationLayers: Pick<
    InheritedPluginLayers,
    'organization' | 'allowedOrganizationItems'
  >;
  organizationView: OrganizationLayerView | undefined;
  agent: ChatTabPluginSelections | undefined;
  effective: ChatTabPluginSelections;
} {
  const tab = state.worktreeChats[
    `${target.projectId}/${target.worktreeId}`
  ]?.tabs.find((t) => t.id === target.chatId);
  if (!tab) throw new Error('Chat is no longer available.');
  const defaults = useGlobalPluginDefaultsStore.getState();
  const global =
    chatSurfaceUsesGlobalPluginDefaults(target.projectId) && defaults.hydrated
      ? globalLayerForConnectorScope(
          defaults.selections,
          getProjectConnectorScope(target.projectId, target.worktreeId),
        )
      : undefined;
  const rawProjectDefaults = projectDefaultsForChat(
    tab,
    getProjectPluginDefaults(
      target.projectId,
      target.worktreeId,
      state.worktreeDefaultPlugins,
    ),
  );
  const projectDefaults = rawProjectDefaults
    ? normalizePluginSelections(rawProjectDefaults)
    : undefined;
  const projectTombstones = getProjectPluginTombstones(target.projectId);
  const organizationView = chatSurfaceUsesGlobalPluginDefaults(target.projectId)
    ? (useOrganizationLayerStore.getState().views[
        `${target.projectId}/${target.worktreeId}`
      ] ?? undefined)
    : undefined;
  const organizationLayers = organizationLayersFor(
    organizationView,
    chatInheritsProjectDefaults(tab),
  );
  const agentId = tab.model ? getAgentModelSelectionId(tab.model) : undefined;
  const agent = useModelCatalogStore
    .getState()
    .snapshot?.agents?.find((entry) => entry.id === agentId)?.pluginSelections;
  const displayed = effectiveChatPluginSelections({
    local: tab.pluginSelections,
    projectDefaults,
    global,
    projectTombstones,
    chatTombstones: tab.disabledGlobalPluginSelections,
    ...organizationLayers,
  });
  return {
    tab,
    global,
    projectDefaults,
    projectTombstones,
    organizationLayers,
    organizationView,
    agent,
    effective: normalizePluginSelections(
      mergeAgentChatPluginSelections(displayed, agent),
    ),
  };
}

export function renderedChatPluginEditingState(
  state: ChatState,
  target: PluginChatTarget,
): ReturnType<typeof chatPluginEditingState> | null {
  return state.worktreeChats[
    `${target.projectId}/${target.worktreeId}`
  ]?.tabs.some((t) => t.id === target.chatId)
    ? chatPluginEditingState(state, target)
    : null;
}

export const CHAT_PLUGINS_BUSY_MESSAGE =
  'Wait for this chat to finish before changing plugins.';

export async function editChatPlugins(
  getState: () => ChatState,
  target: PluginChatTarget,
  edit: (current: ChatTabPluginSelections) => ChatTabPluginSelections,
): Promise<void> {
  return queueDesktopTryItSelectionUpdate(target, async () => {
    if (chatSurfaceUsesGlobalPluginDefaults(target.projectId))
      await useOrganizationLayerStore
        .getState()
        .load(target.projectId, target.worktreeId);
    const {
      tab,
      global,
      projectDefaults,
      projectTombstones,
      organizationLayers,
      agent,
      effective,
    } = chatPluginEditingState(getState(), target);
    if (
      tab.readOnly ||
      tab.pendingInitialCreation ||
      tab.status === 'streaming'
    )
      throw new Error(CHAT_PLUGINS_BUSY_MESSAGE);
    const chosen = edit(effective);
    const stripped = stripAgentOnlyChatPluginSelections(
      chosen,
      agent,
      tab.pluginSelections,
    );
    const { localSelections } = splitChosenChatPluginSelections({
      chosen: stripped,
      projectDefaults,
      global,
      projectTombstones,
      ...organizationLayers,
      previousLocal: tab.pluginSelections,
      previousTombstones: tab.disabledGlobalPluginSelections,
    });
    const { tombstones } = splitChosenChatPluginSelections({
      chosen,
      projectDefaults,
      global,
      projectTombstones,
      ...organizationLayers,
      previousLocal: tab.pluginSelections,
      previousTombstones: tab.disabledGlobalPluginSelections,
    });
    const inherits =
      global !== undefined ||
      projectDefaults !== undefined ||
      organizationLayers.organization !== undefined;
    const response = await saveChatPluginSelections({
      ...target,
      pluginSelections: localSelections,
      ...(inherits ? { disabledGlobalPluginSelections: tombstones } : {}),
      deferredToolsAllowed: tab.deferredToolsAllowed,
      materializeCodexThread: shouldMaterializeCodexThread({
        providerType: tab.providerType,
        executionHarness: tab.executionHarness,
        sdkSessionId: tab.sdkSessionId,
      }),
      expectedCurrentThreadId: tab.sdkSessionId,
    });
    getState().setPluginSelections(
      response.pluginSelections,
      target,
      response.deferredToolsAllowed,
      {
        runtimeAlreadyUpdated: true,
        ...(inherits
          ? {
              disabledGlobalPluginSelections:
                response.disabledGlobalPluginSelections ?? tombstones,
            }
          : {}),
        ...(response.sdkSessionId
          ? { sdkSessionId: response.sdkSessionId }
          : {}),
      },
    );
  });
}

export async function setChatAuthPreferencesFromEffective(
  getState: () => ChatState,
  target: PluginChatTarget,
  next: ChatTabPluginSelections,
): Promise<boolean> {
  const before = chatPluginEditingState(getState(), target).effective;
  const empty = normalizePluginSelections(undefined);
  const removed = {
    ...empty,
    mcpHttpAuthPreferences: subtractPluginSelections(before, next)
      .mcpHttpAuthPreferences,
  };
  const added = {
    ...empty,
    mcpHttpAuthPreferences: subtractPluginSelections(next, before)
      .mcpHttpAuthPreferences,
  };
  return queueDesktopTryItSelectionUpdate(target, async () => {
    const {
      tab,
      global,
      projectDefaults,
      projectTombstones,
      organizationLayers,
      effective,
    } = chatPluginEditingState(getState(), target);
    if (
      tab.readOnly ||
      tab.pendingInitialCreation ||
      tab.status === 'streaming'
    )
      throw new Error(CHAT_PLUGINS_BUSY_MESSAGE);
    const inherited = inheritedPluginSelections({
      projectDefaults,
      global,
      projectTombstones,
      ...organizationLayers,
    });
    const chosen = unionPluginSelections(
      subtractPluginSelections(effective, removed),
      added,
    );
    const { mcpHttpAuthPreferences } = inherited
      ? subtractPluginSelections(chosen, inherited)
      : chosen;
    const local = { ...normalizePluginSelections(tab.pluginSelections) };
    if (mcpHttpAuthPreferences)
      local.mcpHttpAuthPreferences = mcpHttpAuthPreferences;
    else delete local.mcpHttpAuthPreferences;
    const previous = JSON.stringify(tab.pluginSelections);
    const response = await saveChatPluginSelections({
      ...target,
      pluginSelections: local,
      deferredToolsAllowed: tab.deferredToolsAllowed,
      materializeCodexThread: shouldMaterializeCodexThread({
        providerType: tab.providerType,
        executionHarness: tab.executionHarness,
        sdkSessionId: tab.sdkSessionId,
      }),
      expectedCurrentThreadId: tab.sdkSessionId,
    });
    const current = JSON.stringify(
      chatPluginEditingState(getState(), target).tab.pluginSelections,
    );
    if (
      current !== previous &&
      current !== JSON.stringify(response.pluginSelections)
    )
      return false;
    return (
      getState().setPluginSelections(
        response.pluginSelections,
        target,
        response.deferredToolsAllowed,
        {
          runtimeAlreadyUpdated: true,
          ...(response.sdkSessionId
            ? { sdkSessionId: response.sdkSessionId }
            : {}),
        },
      ) !== undefined
    );
  });
}

export async function applyNewChatPluginSelections(
  getState: () => ChatState,
  target: PluginChatTarget,
  plugins: {
    pluginSelections: ChatTabPluginSelections;
    disabledGlobalPluginSelections?: PluginSelectionTombstones;
  },
): Promise<void> {
  const tombstones = plugins.disabledGlobalPluginSelections ?? {};
  const response = await saveChatPluginSelections({
    ...target,
    pluginSelections: plugins.pluginSelections,
    disabledGlobalPluginSelections: tombstones,
  });
  getState().setPluginSelections(
    response.pluginSelections,
    target,
    response.deferredToolsAllowed,
    {
      runtimeAlreadyUpdated: true,
      disabledGlobalPluginSelections:
        response.disabledGlobalPluginSelections ?? tombstones,
      ...(response.sdkSessionId ? { sdkSessionId: response.sdkSessionId } : {}),
    },
  );
}

export async function saveMenuPluginSelections(
  getState: () => ChatState,
  target: PluginChatTarget,
  next: ChatTabPluginSelections,
): Promise<void> {
  const { projectId, worktreeId, chatId } = target;
  const findTab = ():
    | ChatState['worktreeChats'][string]['tabs'][number]
    | undefined =>
    getState().worktreeChats[`${projectId}/${worktreeId}`]?.tabs.find(
      ({ id }) => id === chatId,
    );
  const shown = findTab();
  if (
    !shown ||
    shown.readOnly ||
    shown.pendingInitialCreation ||
    isWebCoreScope(projectId) ||
    isPairedComputerId(projectId) ||
    isPipelineEditorChatScope(projectId, worktreeId)
  ) {
    getState().setPluginSelections(next, target);
    return;
  }
  const before = normalizePluginSelections(shown.pluginSelections);
  const removed = subtractPluginSelections(before, next);
  const added = subtractPluginSelections(next, before);
  await queueDesktopTryItSelectionUpdate(target, async () => {
    const response = await saveChatPluginSelections({
      ...target,
      pluginSelections: unionPluginSelections(
        subtractPluginSelections(
          normalizePluginSelections(findTab()?.pluginSelections),
          removed,
        ),
        added,
      ),
    });
    getState().setPluginSelections(
      response.pluginSelections,
      target,
      response.deferredToolsAllowed,
      {
        runtimeAlreadyUpdated: true,
        ...(response.sdkSessionId
          ? { sdkSessionId: response.sdkSessionId }
          : {}),
      },
    );
  });
}
