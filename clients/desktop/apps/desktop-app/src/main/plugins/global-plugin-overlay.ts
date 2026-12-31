import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { hasAnySelections } from '@canopy/desktop-shared/types';
import { isCuratedPluginMarketplaceId } from '@canopy/protocol/plugins';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  accountMcpConnectionForRef,
  chatInheritsProjectDefaults,
  chatSurfaceUsesGlobalPluginDefaults,
  accountMcpPinnedServerKey,
  legacyAccountMcpConnectionId,
  effectiveChatPluginSelections,
  effectiveGlobalPluginSelections,
  effectivePluginSelections,
  normalizePluginSelectionTombstones,
  splitChosenChatPluginSelections,
  VISUALIZE_DEFAULT,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import {
  DEFAULT_PREFERENCES,
  readPreferencesFile,
} from '../lib/preferences-store';
import { readProjectPluginDefaults } from '../lib/workspace-persistence';
import {
  loadAccountMcpRefConnections,
  normalizeAccountMcpSelections,
  normalizeAccountMcpTombstones,
} from '../mcp/account-catalog';
import { isChatTabFieldUnread } from '../canopy-runtime/daemon-chat-tab-fields';
import { readPersistedChatPluginInheritance } from '../lib/chat-tabs-reader';
import { readChatAuthorizationFacts } from '../services/chat-authorization-facts';
import type { AuthorizationFactsReadOptions } from '../canopy-runtime/daemon-chat-authorization-facts-route';
import { pluginDefaultsWorkspaceId } from './plugin-defaults-revision';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  inheritedProjectPluginDefaults,
  type ProjectPluginDefaults,
} from './project-plugin-defaults-cache';
import type { ConnectorScope } from '@canopy/desktop-shared/lib/connector-scope';
import type { PickLayers } from './gone-picks';
import {
  resolveCachedConnectorScope,
  resolveConnectorScope,
} from './connector-scope';
import { withOnlyAllowedOrganizationRefs } from '@canopy/desktop-shared/lib/organization-capabilities';
import { organizationLayerForWorkspace } from '../organization-capabilities/service';
import {
  chatVisualsPromptEligible,
  IMPLICIT_VISUALIZE_ONLY,
  type ChatVisualsEligibility,
} from '../lib/chat-visuals-feature-flag';
import { isCoworkWorkspace } from '../lib/workspace-registry';

type SessionHarness = 'claude' | 'codex' | 'cursor' | 'opencode';

export interface ChatPluginOverlayTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType?: string;
  assistantMode?: ChatVisualsEligibility['assistantMode'];
  accountResolution?: 'unattended';
}

export type ChatPluginOverlayOptions =
  | boolean
  | {
      chatTombstones?: PluginSelectionTombstones;
      inheritsProjectDefaults?: boolean;
      includeChatTombstones?: boolean;
      draft?: never;
    }
  | { draft: true }
  | undefined;

export interface EffectiveChatPluginContext {
  selections: ChatTabPluginSelections;
  preferences?: PreferencesData;
  chatTombstones?: PluginSelectionTombstones;
  connectorScope?: ConnectorScope;
  defaultsUnread?: true;
  untouchedAppPlugins?: ReadonlySet<string>;
  layers?: PickLayers;
}

type PluginRef = ChatTabPluginSelections['pluginRefs'][number];

export const pluginRefKey = (ref: PluginRef): string =>
  JSON.stringify([ref.marketplaceId, ref.pluginName.toLowerCase()]);

function untouchedAppPlugins(
  preferences: PreferencesData,
  chosen: readonly (ChatTabPluginSelections | undefined)[],
): ReadonlySet<string> {
  const added = new Set(
    (preferences.initializedCuratedPluginDefaults ?? []).map((name) =>
      name.toLowerCase(),
    ),
  );
  const on = (preferences.globalPluginSelections?.pluginRefs ?? []).filter(
    (ref) => isCuratedPluginMarketplaceId(ref.marketplaceId),
  );
  const names = new Set(on.map((ref) => ref.pluginName.toLowerCase()));
  if (names.size !== added.size || [...names].some((name) => !added.has(name)))
    return new Set();
  const elsewhere = new Set(
    chosen.flatMap((layer) => (layer?.pluginRefs ?? []).map(pluginRefKey)),
  );
  return new Set(on.map(pluginRefKey).filter((key) => !elsewhere.has(key)));
}

export async function resolveEffectiveChatPluginContext(
  localSelections: ChatTabPluginSelections | undefined,
  target: ChatPluginOverlayTarget,
  overlay: ChatPluginOverlayOptions,
  sessionHarness?: SessionHarness,
): Promise<EffectiveChatPluginContext> {
  const pins = (localSelections?.mcpServerRefs ?? []).filter(
    (ref) =>
      ref.owner === undefined &&
      (target.accountResolution === 'unattended'
        ? legacyAccountMcpConnectionId(ref.serverId) !== undefined
        : accountMcpPinnedServerKey(ref.serverId) !== undefined),
  );
  if (pins.length === 0)
    return resolveChatPluginLayers(
      localSelections,
      target,
      overlay,
      sessionHarness,
    );
  const connections = await loadAccountMcpRefConnections();
  const pinnedConfigs = new Set(
    pins.map((ref) => {
      const connection = accountMcpConnectionForRef(ref, connections ?? []);
      if (
        !connection ||
        connection.enabled === false ||
        connection.status !== 'CONNECTED'
      )
        throw new Error(
          'Account MCP connection is unavailable. Connect again.',
        );
      return JSON.stringify([connection.serverKey, connection.configId]);
    }),
  );
  const context = await resolveChatPluginLayers(
    localSelections,
    target,
    overlay,
    sessionHarness,
  );
  return {
    ...context,
    selections: {
      ...context.selections,
      mcpServerRefs: [
        ...(context.selections.mcpServerRefs ?? []).filter(
          (ref) =>
            !pins.some(
              (pin) =>
                pin.serverId === ref.serverId && pin.configId === ref.configId,
            ) &&
            (ref.owner !== undefined ||
              !pinnedConfigs.has(JSON.stringify([ref.serverId, ref.configId]))),
        ),
        ...pins,
      ],
    },
  };
}

async function resolveChatPluginLayers(
  localSelections: ChatTabPluginSelections | undefined,
  target: ChatPluginOverlayTarget,
  overlay: ChatPluginOverlayOptions,
  sessionHarness?: SessionHarness,
): Promise<EffectiveChatPluginContext> {
  const local = await normalizeAccountMcpSelections(
    normalizePluginSelections(localSelections),
  );
  const visualDefault =
    sessionHarness &&
    chatVisualsPromptEligible(
      target.providerType ?? sessionHarness,
      isCoworkWorkspace(target.projectId) ? 'cowork' : 'worktree',
      target.assistantMode,
    )
      ? VISUALIZE_DEFAULT
      : undefined;
  function withVisualDefault(
    selections: ChatTabPluginSelections,
    tombstones: (PluginSelectionTombstones | undefined)[] = [],
  ): ChatTabPluginSelections & { [IMPLICIT_VISUALIZE_ONLY]?: true } {
    if (!visualDefault) return selections;
    const merged = effectivePluginSelections(
      selections,
      visualDefault,
      tombstones,
    );
    return !hasAnySelections(selections) && merged.pluginRefs.length > 0
      ? { ...merged, [IMPLICIT_VISUALIZE_ONLY]: true }
      : merged;
  }
  const ownVisual = (
    ...chosen: (ChatTabPluginSelections | undefined)[]
  ): string[] => {
    const picked = new Set(
      chosen.flatMap((layer) => (layer?.pluginRefs ?? []).map(pluginRefKey)),
    );
    return (visualDefault?.pluginRefs ?? [])
      .map(pluginRefKey)
      .filter((key) => !picked.has(key));
  };
  if (!overlay)
    return {
      selections: withVisualDefault(local),
      ...(visualDefault && { untouchedAppPlugins: new Set(ownVisual(local)) }),
    };
  const savedPreferences = await readPreferencesFile().catch(() => undefined);
  const preferences = savedPreferences ?? DEFAULT_PREFERENCES;
  const global = await normalizeAccountMcpSelections(
    normalizePluginSelections(preferences.globalPluginSelections),
  );
  const projectLayer = await readProjectPluginDefaults(
    pluginDefaultsWorkspaceId(target),
  ).catch(() => undefined);
  const projectDefaults = await normalizeAccountMcpSelections(
    normalizePluginSelections(
      projectLayer &&
        inheritedProjectPluginDefaults(projectLayer, target.accountResolution),
    ),
  );
  const workspaceScope = chatSurfaceUsesGlobalPluginDefaults(target.projectId)
    ? await resolveCachedConnectorScope(target)
    : undefined;
  const organization = await organizationLayerForWorkspace(
    pluginDefaultsWorkspaceId(target),
    workspaceScope,
  ).catch(() => undefined);
  const unreadLayers =
    savedPreferences === undefined ||
    projectLayer === undefined ||
    projectLayer.unread === true ||
    (organization === undefined &&
      workspaceScope !== undefined &&
      workspaceScope.kind !== 'personal')
      ? { defaultsUnread: true as const }
      : {};
  if (
    !visualDefault &&
    !hasAnySelections(global) &&
    !hasAnySelections(projectDefaults) &&
    organization === undefined
  ) {
    const allowedLocal = withOnlyAllowedOrganizationRefs(
      local,
      undefined,
    ).selections;
    const wantsTombstones =
      typeof overlay === 'object' &&
      overlay.draft !== true &&
      overlay.includeChatTombstones === true;
    if (!wantsTombstones)
      return { selections: allowedLocal, preferences, ...unreadLayers };
    let supplied = overlay.chatTombstones;
    if (supplied === undefined) {
      try {
        supplied = (
          await readPersistedChatPluginInheritance(
            target.projectId,
            target.worktreeId,
            target.chatId,
          )
        ).tombstones;
      } catch (error) {
        if (isChatTabFieldUnread(error)) throw error;
      }
    }
    const tombstones = await normalizeAccountMcpTombstones(
      normalizePluginSelectionTombstones(supplied),
    );
    return {
      selections: allowedLocal,
      preferences,
      ...unreadLayers,
      ...(tombstones ? { chatTombstones: tombstones } : {}),
    };
  }
  const supplied =
    typeof overlay !== 'object'
      ? {}
      : overlay.draft
        ? {
            chatTombstones: splitChosenChatPluginSelections({
              chosen: local,
              projectDefaults,
            }).tombstones,
            inheritsProjectDefaults: true,
          }
        : overlay;
  let chatTombstones = supplied.chatTombstones;
  let inheritsProjectDefaults = supplied.inheritsProjectDefaults;
  let defaultsUnread = false;
  if (
    chatTombstones === undefined ||
    (inheritsProjectDefaults === undefined &&
      (hasAnySelections(projectDefaults) || organization !== undefined))
  ) {
    try {
      const persisted = await readPersistedChatPluginInheritance(
        target.projectId,
        target.worktreeId,
        target.chatId,
      );
      chatTombstones ??= persisted.tombstones;
      inheritsProjectDefaults ??= persisted.inheritsProjectDefaults;
    } catch (error) {
      if (isChatTabFieldUnread(error)) {
        if (
          typeof overlay === 'object' &&
          overlay.draft !== true &&
          overlay.includeChatTombstones
        )
          throw error;
        defaultsUnread = true;
        inheritsProjectDefaults = false;
      }
    }
  }
  const normalizedChatTombstones = await normalizeAccountMcpTombstones(
    normalizePluginSelectionTombstones(chatTombstones),
  );
  const connectorScope =
    (global.mcpServerRefs?.length ?? 0) > 0
      ? (workspaceScope ?? (await resolveConnectorScope(target)))
      : undefined;
  const projectTombstones = await normalizeAccountMcpTombstones(
    projectLayer?.disabledGlobalPluginSelections,
  );
  const selections = effectiveChatPluginSelections({
    local,
    projectDefaults:
      inheritsProjectDefaults === false ? undefined : projectDefaults,
    global: defaultsUnread ? undefined : global,
    projectTombstones,
    chatTombstones: normalizedChatTombstones,
    ...(connectorScope ? { connectorScope } : {}),
    ...(organization && inheritsProjectDefaults !== false
      ? { organization: organization.layer }
      : {}),
    ...(organization ? { allowedOrganizationItems: organization.allowed } : {}),
  });
  return {
    selections: defaultsUnread
      ? selections
      : withVisualDefault(selections, [
          projectTombstones,
          normalizedChatTombstones,
        ]),
    preferences,
    layers: {
      ...(inheritsProjectDefaults !== false && {
        project: projectDefaults,
        ...(organization && { organization: organization.layer }),
      }),
      ...(!defaultsUnread && { global }),
    },
    ...(defaultsUnread ? { defaultsUnread: true as const } : unreadLayers),
    untouchedAppPlugins: new Set([
      ...untouchedAppPlugins(preferences, [
        local,
        projectDefaults,
        organization?.layer,
      ]),
      ...ownVisual(local, projectDefaults, global, organization?.layer),
    ]),
    ...(normalizedChatTombstones
      ? { chatTombstones: normalizedChatTombstones }
      : {}),
    ...(connectorScope ? { connectorScope } : {}),
  };
}

export interface AgentPluginPicks {
  readonly selections: ChatTabPluginSelections;
  readonly dropped: ChatTabPluginSelections;
  withoutTurnedOff(picks: ChatTabPluginSelections): ChatTabPluginSelections;
}

export async function resolveAgentPluginPicks(
  agent: ChatTabPluginSelections,
  target: ChatPluginOverlayTarget,
  turnedOff: PluginSelectionTombstones | undefined,
): Promise<AgentPluginPicks> {
  const picks = await normalizeAccountMcpSelections(
    normalizePluginSelections(agent),
  );
  const workspaceId = pluginDefaultsWorkspaceId(target);
  const [organization, projectLayer, chatTombstones] = await Promise.all([
    resolveConnectorScope(target).then((scope) =>
      organizationLayerForWorkspace(workspaceId, scope),
    ),
    readProjectPluginDefaults(workspaceId),
    normalizeAccountMcpTombstones(
      normalizePluginSelectionTombstones(turnedOff),
    ),
  ]);
  const projectTombstones = await normalizeAccountMcpTombstones(
    projectLayer.disabledGlobalPluginSelections,
  );
  const withoutTurnedOff: AgentPluginPicks['withoutTurnedOff'] = (chosen) =>
    effectiveGlobalPluginSelections(chosen, [
      projectTombstones,
      chatTombstones,
    ]);
  const { selections, dropped } = withOnlyAllowedOrganizationRefs(
    picks,
    organization?.allowed,
  );
  return { selections, dropped, withoutTurnedOff };
}

export async function resolveBackgroundChatPluginSelections(
  local: ChatTabPluginSelections | undefined,
  target: ChatPluginOverlayTarget,
  options?: AuthorizationFactsReadOptions,
): Promise<ChatTabPluginSelections | undefined> {
  if (!chatSurfaceUsesGlobalPluginDefaults(target.projectId)) return local;
  let projectLayer: ProjectPluginDefaults | undefined;
  try {
    projectLayer = await readProjectPluginDefaults(
      pluginDefaultsWorkspaceId(target),
    );
  } catch {
    projectLayer = undefined;
  }
  const projectDefaults = normalizePluginSelections(
    projectLayer &&
      inheritedProjectPluginDefaults(projectLayer, target.accountResolution),
  );
  const organization = await organizationLayerForWorkspace(
    pluginDefaultsWorkspaceId(target),
    await resolveCachedConnectorScope(target),
  ).catch(() => undefined);
  if (!hasAnySelections(projectDefaults) && organization === undefined)
    return local
      ? withOnlyAllowedOrganizationRefs(local, undefined).selections
      : local;
  const chat = await readChatAuthorizationFacts(
    target.projectId,
    target.worktreeId,
    target.chatId,
    options,
  ).catch(() => undefined);
  const inherits = chatInheritsProjectDefaults(chat);
  return effectiveChatPluginSelections({
    local,
    projectDefaults: inherits ? projectDefaults : undefined,
    chatTombstones: normalizePluginSelectionTombstones(
      chat?.disabledGlobalPluginSelections,
    ),
    ...(organization && inherits ? { organization: organization.layer } : {}),
    ...(organization ? { allowedOrganizationItems: organization.allowed } : {}),
  });
}

export async function readAutomationProjectDefaults(
  projectId: string,
): Promise<ChatTabPluginSelections | undefined> {
  const defaults = inheritedProjectPluginDefaults(
    await readProjectPluginDefaults(resolveCoworkWorkspaceId(projectId)),
    'unattended',
  );
  return defaults && hasAnySelections(defaults) ? defaults : undefined;
}

export async function resolveEffectiveChatPluginSelections(
  localSelections: ChatTabPluginSelections | undefined,
  target: ChatPluginOverlayTarget,
  overlay: ChatPluginOverlayOptions,
): Promise<ChatTabPluginSelections> {
  return (
    await resolveEffectiveChatPluginContext(localSelections, target, overlay)
  ).selections;
}
