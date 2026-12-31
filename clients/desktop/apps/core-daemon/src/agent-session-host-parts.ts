import type { OpenCodeHostPort } from '@canopy/core-runtime/node/agent/providers/opencode';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { AgentProviderHostTypeAugmentationsLoaded } from '@canopy/desktop-shared/node/agent/providers/host-type-augmentations';
import { buildCursorCapabilityProjection } from '@canopy/desktop-shared/node/cursor/capability-projection';
import {
  discoverInheritedCursorCapabilities,
  emptyInheritedCursorCapabilities,
  type InheritedCursorCapabilities,
} from '@canopy/desktop-shared/node/cursor/inherited-capabilities';
import { resolveInheritedCursorRoots } from '@canopy/desktop-shared/node/cursor/inherited-roots';
import {
  buildCoworkInjectedToolPrompt,
  buildWorktreeInjectedToolPrompt,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/prompt';
import { buildLocalMemoryPromptNudge } from '@canopy/execution-engine/lib/canopy-tool-prompt/worktree-session';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type {
  WorkerAgentTurnCapabilities,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { GatedTurnMcp } from './agent-host-in-process';

export type _SessionHostAugmentations =
  AgentProviderHostTypeAugmentationsLoaded;

export interface SessionHostTurn {
  readonly preferences: PreferencesData;
  readonly served: ReadonlySet<CanopyToolKey>;
  readonly inherited?: WorkerAgentTurnCapabilities['plugins'];
  readonly capabilities: Pick<
    WorkerAgentTurnCapabilities,
    'skills' | 'plugins'
  >;
  readonly mcp?: GatedTurnMcp;
}

export interface SessionHost {
  readonly current: (member: string) => SessionHostTurn;
  readonly homeEnvironment: () =>
    | Readonly<Record<string, string | undefined>>
    | undefined;
  readonly log: (message: string, details?: unknown) => void;
}

export function sessionPluginSelections({
  capabilities: { skills, plugins },
  mcp,
}: Pick<SessionHostTurn, 'capabilities' | 'mcp'>): ChatTabPluginSelections {
  return {
    collectionIds: [],
    pluginRefs: plugins.map(({ marketplaceId, pluginName }) => ({
      marketplaceId,
      pluginName,
    })),
    skillRefs: skills.map(({ name, sourceDir }) => ({
      sourceId: sourceDir,
      skillName: name,
    })),
    ...(mcp && { mcpServerRefs: [...mcp.refs] }),
  };
}

export function createSessionPlugins({
  current,
  homeEnvironment,
  log,
}: SessionHost): OpenCodeHostPort['plugins'] {
  const inheritedByTurn = new WeakMap<
    SessionHostTurn,
    InheritedCursorCapabilities
  >();

  return Object.freeze<OpenCodeHostPort['plugins']>({
    resolveEffectiveChatPluginContext: () => {
      const turn = current('resolveEffectiveChatPluginContext');
      return Promise.resolve({
        selections: sessionPluginSelections(turn),
        preferences: turn.preferences,
      });
    },
    requestChatTombstones: (overlay) => overlay,
    discoverHomeCapabilities: async ({ signal }) => {
      const turn = current('discoverHomeCapabilities');
      let inherited: InheritedCursorCapabilities =
        emptyInheritedCursorCapabilities();
      try {
        inherited = await discoverInheritedCursorCapabilities(
          resolveInheritedCursorRoots(homeEnvironment() ?? process.env),
        );
      } catch (error) {
        signal?.throwIfAborted();
        log('Skills from the home folder could not be read.', error);
      }
      signal?.throwIfAborted();
      inheritedByTurn.set(turn, inherited);
      return {
        inherited,
        inheritedPluginRefs: (turn.inherited ?? []).map(
          ({ marketplaceId, pluginName, path }) => ({
            marketplaceId,
            pluginName,
            installPath: path,
          }),
        ),
      };
    },
    refreshInvocableInventoryAfterMutation: () => undefined,
    resolvePlugins: async () => {
      const turn = current('resolvePlugins');
      const { skills } = turn.capabilities;
      const plugins = [...turn.capabilities.plugins, ...(turn.inherited ?? [])];
      const cursorNotices: string[] = [];
      const warnings: string[] = [];
      const cursorCapabilities = buildCursorCapabilityProjection(
        skills.map(({ name, description, sourceDir }) => ({
          ref: { sourceId: sourceDir, skillName: name },
          sourceDir,
          description,
        })),
        plugins.map(({ path, ...plugin }) => ({
          ...plugin,
          pluginPath: path,
        })),
        new Set(
          plugins.flatMap(({ path, removeMcpServers }) =>
            removeMcpServers ? [path] : [],
          ),
        ),
        cursorNotices,
        warnings,
        inheritedByTurn.get(turn),
      );
      const servers = await turn.mcp?.open();
      return {
        sdkPlugins: plugins.map(({ path }) => ({
          type: 'local' as const,
          path,
        })),
        skillPluginDir: null,
        mcpServers: servers?.mcpServers ?? {},
        mcpServerBindings: servers?.mcpServerBindings ?? {},
        warnings,
        cursorNotices,
        cursorCapabilities,
      };
    },
    buildCursorCapabilityProjection,
  });
}

export function createSessionToolPrompts({
  current,
}: Pick<SessionHost, 'current'>): Pick<
  OpenCodeHostPort['tools'],
  | 'buildCoworkInjectedToolPrompt'
  | 'buildLocalMemoryPromptNudge'
  | 'buildWorktreeInjectedToolPrompt'
> {
  return {
    buildCoworkInjectedToolPrompt: (provider, visuals, deferred) =>
      buildCoworkInjectedToolPrompt(provider, visuals, deferred),
    buildWorktreeInjectedToolPrompt: (
      provider,
      codeGraph,
      splitAgents,
      visuals,
      deferred,
    ) =>
      buildWorktreeInjectedToolPrompt(
        provider,
        codeGraph,
        splitAgents,
        visuals,
        deferred,
        current('buildWorktreeInjectedToolPrompt').served,
      ),
    buildLocalMemoryPromptNudge: (enabled, privateMemory) => {
      const { served } = current('buildLocalMemoryPromptNudge');
      return buildLocalMemoryPromptNudge(
        enabled && served.has('save_memory') && served.has('search_memory'),
        privateMemory,
      );
    },
  };
}

export async function keepSessionInstructions(
  repository: Pick<ChatStateV2Repository, 'transactWith'> | undefined,
  { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
  turnRunId: string,
  globalInstructionsBlock: string | null,
): Promise<void> {
  if (globalInstructionsBlock === null) return;
  await repository?.transactWith(
    { projectId, worktreeId },
    ({ tabsFile }, _revision, { turnLaunchAttempts }) => {
      const tab = tabsFile.tabs.find(({ id }) => id === chatId);
      return tab &&
        tab.kind !== 'file' &&
        tab.globalInstructionsSnapshot !== globalInstructionsBlock &&
        turnLaunchAttempts?.runHolding(chatId, turnRunId)
        ? [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: { globalInstructionsSnapshot: globalInstructionsBlock },
            },
          ]
        : [];
    },
    { source: 'provider', chatIds: [chatId] },
  );
}
