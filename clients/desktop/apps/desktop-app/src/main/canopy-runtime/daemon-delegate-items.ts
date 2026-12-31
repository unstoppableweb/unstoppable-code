import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  chatSurfaceUsesGlobalPluginDefaults,
  normalizePluginSelectionTombstones,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  WorkerAgentDelegateItem,
  WorkerAgentDelegateItemRef,
  WorkerAgentDelegateItems,
  WorkerAgentDelegateItemsRequest,
} from '@canopy/protocol/canopy-core';
import { readPreferencesFile } from '../lib/preferences-store';
import { codexPolicyForTurn } from '../plugins/codex-plugin-state-need';
import {
  resolveAgentPluginPicks,
  resolveEffectiveChatPluginContext,
} from '../plugins/global-plugin-overlay';
import {
  describeTurnPlugins,
  describeTurnServer,
  resolveEffectivePluginSelectionRefs,
  resolveTurnCapabilitySources,
  type TurnMcpRoutes,
} from '../plugins/plugin-resolver';
import {
  chosenFor,
  NOTHING_TURNED_OFF,
  unpreparedReason,
} from './daemon-turn-capabilities';
import type { DaemonTurnMcpLeases } from './daemon-turn-mcp-servers';

type Refs = Awaited<ReturnType<typeof resolveEffectivePluginSelectionRefs>>;
type Item = WorkerAgentDelegateItem;
type Left = WorkerAgentDelegateItems['leftOut'][number];

const refused = (...unprepared: string[]): WorkerAgentDelegateItems => ({
  items: [],
  leftOut: [],
  unprepared,
});

const keyOf = (ref: WorkerAgentDelegateItemRef): string => {
  switch (ref.kind) {
    case 'skill':
      return JSON.stringify([ref.kind, ref.sourceId, ref.skillName]);
    case 'plugin':
      return JSON.stringify([
        ref.kind,
        ref.marketplaceId,
        ref.pluginName.toLowerCase(),
      ]);
    case 'mcp':
      return JSON.stringify([
        ref.kind,
        ref.serverId,
        ref.configId,
        ref.organizationId ?? null,
      ]);
  }
};

function refsIn({
  skillRefs,
  pluginRefs,
  mcpServerRefs = [],
}: ChatTabPluginSelections): WorkerAgentDelegateItemRef[] {
  return [
    ...skillRefs.map(({ sourceId, skillName }) => ({
      kind: 'skill' as const,
      sourceId,
      skillName,
    })),
    ...pluginRefs.map(({ marketplaceId, pluginName }) => ({
      kind: 'plugin' as const,
      marketplaceId,
      pluginName,
    })),
    ...mcpServerRefs.map(({ serverId, configId, owner }) => ({
      kind: 'mcp' as const,
      serverId,
      configId,
      ...(owner && { organizationId: owner.organizationId }),
    })),
  ];
}

const refsOf = ({
  skillRefs,
  pluginRefs,
  mcpServerRefs,
  sharedConnectionRefs = [],
}: Refs): WorkerAgentDelegateItemRef[] =>
  refsIn({
    collectionIds: [],
    skillRefs,
    pluginRefs,
    mcpServerRefs: [
      ...mcpServerRefs,
      ...sharedConnectionRefs.map(({ serverId, configId, organizationId }) => ({
        serverId,
        configId,
        owner: { type: 'organization' as const, organizationId },
      })),
    ],
  });

function selectionsOf(
  refs: readonly WorkerAgentDelegateItemRef[],
  { mcpHttpAuthPreferences }: ChatTabPluginSelections,
): ChatTabPluginSelections {
  return {
    collectionIds: [],
    skillRefs: refs.flatMap((ref) =>
      ref.kind === 'skill'
        ? [{ sourceId: ref.sourceId, skillName: ref.skillName }]
        : [],
    ),
    pluginRefs: refs.flatMap((ref) =>
      ref.kind === 'plugin'
        ? [{ marketplaceId: ref.marketplaceId, pluginName: ref.pluginName }]
        : [],
    ),
    mcpServerRefs: refs.flatMap((ref) =>
      ref.kind === 'mcp'
        ? [
            {
              serverId: ref.serverId,
              configId: ref.configId,
              ...(ref.organizationId !== undefined && {
                owner: {
                  type: 'organization' as const,
                  organizationId: ref.organizationId,
                },
              }),
            },
          ]
        : [],
    ),
    ...(mcpHttpAuthPreferences && { mcpHttpAuthPreferences }),
  };
}

async function leftRef(ref: WorkerAgentDelegateItemRef): Promise<Left> {
  if (ref.kind === 'skill') return { kind: 'skill', name: ref.skillName };
  if (ref.kind === 'plugin') return { kind: 'plugin', name: ref.pluginName };
  const shared = ref.organizationId !== undefined;
  const { name } = await describeTurnServer(ref, shared);
  return { kind: 'MCP server', name };
}

const without = (
  all: ChatTabPluginSelections,
  kept: ChatTabPluginSelections,
): WorkerAgentDelegateItemRef[] => {
  const keys = new Set(refsIn(kept).map(keyOf));
  return refsIn(all).filter((ref) => !keys.has(keyOf(ref)));
};

function disabledIn({ disabledRefs }: Refs): {
  readonly refs: WorkerAgentDelegateItemRef[];
  readonly collections: string[];
} {
  const refs: WorkerAgentDelegateItemRef[] = [];
  const collections: string[] = [];
  for (const ref of disabledRefs) {
    if (ref.kind === 'collection') collections.push(ref.collectionId);
    else if (ref.kind === 'skill')
      refs.push({
        kind: 'skill',
        sourceId: ref.sourceId,
        skillName: ref.skillName,
      });
    else if (ref.kind === 'plugin')
      refs.push({
        kind: 'plugin',
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
      });
    else if (ref.kind === 'mcp-config')
      refs.push({
        kind: 'mcp',
        serverId: ref.serverId,
        configId: ref.configId,
      });
  }
  return { refs, collections };
}

export async function agentItemsForDelegate(
  request: WorkerAgentDelegateItemsRequest,
  signal: AbortSignal,
  mcpLeases?: () => Pick<DaemonTurnMcpLeases, 'open'>,
): Promise<WorkerAgentDelegateItems> {
  const { projectId, worktreeId, chatId, provider, load } = request;
  const target = { projectId, worktreeId, chatId, providerType: provider };
  const policy = codexPolicyForTurn(provider);
  try {
    const preferences = await readPreferencesFile();
    const agent = normalizePluginSelections(request.agent);
    const picks = await resolveAgentPluginPicks(
      agent,
      target,
      normalizePluginSelectionTombstones(request.turnedOff),
    );
    const chosen = picks.withoutTurnedOff(picks.selections);
    const warnings: string[] = [];
    const found = await resolveEffectivePluginSelectionRefs(
      chosen,
      warnings,
      projectId,
      preferences,
      undefined,
      policy,
    );
    signal.throwIfAborted();
    if (warnings.length > 0)
      return refused(
        ...warnings.map((warning) => warning.replace(/, skipping\.$/, '.')),
      );
    const all = selectionsOf(refsOf(found), agent);
    const kept = picks.withoutTurnedOff(all);
    const refs = refsIn(kept);
    const disabled = disabledIn(found);
    const leftOut: Left[] = [
      ...[
        ...picks.selections.collectionIds.filter(
          (each) => !chosen.collectionIds.includes(each),
        ),
        ...disabled.collections,
      ].map((name) => ({ kind: 'collection', name })),
      ...(await Promise.all(
        [
          ...refsIn(picks.dropped),
          ...without(picks.selections, chosen),
          ...disabled.refs,
          ...without(all, kept),
        ].map(leftRef),
      )),
    ];

    const chat = await resolveEffectiveChatPluginContext(
      await chosenFor(request),
      target,
      chatSurfaceUsesGlobalPluginDefaults(projectId)
        ? {
            chatTombstones:
              normalizePluginSelectionTombstones(request.turnedOff) ??
              NOTHING_TURNED_OFF,
            inheritsProjectDefaults: request.inheritsProjectDefaults,
            includeChatTombstones: true,
          }
        : false,
    );
    const inChat = new Set(
      refsOf(
        await resolveEffectivePluginSelectionRefs(
          chat.selections,
          [],
          projectId,
          preferences,
          undefined,
          policy,
        ),
      ).map(keyOf),
    );
    const pluginRefs = refs.flatMap((ref) =>
      ref.kind === 'plugin' ? [ref] : [],
    );
    const plugins = new Map(
      (await describeTurnPlugins(pluginRefs, provider, preferences)).map(
        (plugin, index) => [pluginRefs[index], plugin] as const,
      ),
    );
    const items: Item[] = [];
    const unusable: string[] = [];
    for (const ref of refs) {
      const has = inChat.has(keyOf(ref));
      if (ref.kind === 'skill')
        items.push({ ref, name: ref.skillName, inChat: has, servers: [] });
      else if (ref.kind === 'mcp') {
        const server = await describeTurnServer(
          ref,
          ref.organizationId !== undefined,
        );
        items.push({
          ref,
          name: server.name,
          inChat: has,
          servers: [{ name: server.name, digests: [...server.digests] }],
        });
      } else {
        const plugin = plugins.get(ref);
        if (!plugin || plugin === 'other-agent')
          unusable.push(
            plugin === 'other-agent'
              ? `The plugin "${ref.pluginName}" isn't made for ${provider === 'claude' ? 'Claude' : 'Codex'}.`
              : `The plugin "${ref.pluginName}" isn't ready on this computer.`,
          );
        else
          items.push({
            ref,
            name: plugin.pluginName,
            inChat: has,
            servers: plugin.servers.map(({ name, digest }) => ({
              name,
              digests: [digest],
            })),
          });
      }
    }
    signal.throwIfAborted();
    if (unusable.length > 0) return refused(...unusable);
    const listed = { items, leftOut, unprepared: [] };
    if (!load) return listed;

    const known = new Set(items.map(({ ref }) => keyOf(ref)));
    if (!mcpLeases || !load.refs.every((ref) => known.has(keyOf(ref))))
      return listed;
    const exact = selectionsOf(load.refs, agent);
    const { resolved, servers } = await mcpLeases().open(
      load.mcp,
      chatId,
      (routes: TurnMcpRoutes) =>
        resolveTurnCapabilitySources(
          exact,
          { projectId, worktreeId },
          provider,
          exact,
          preferences,
          routes,
        ),
      signal,
    );
    signal.throwIfAborted();
    if (resolved.unprepared.length > 0) return refused(...resolved.unprepared);
    return {
      ...listed,
      loaded: {
        skills: resolved.skills.map(({ from, ...skill }) => ({
          ...skill,
          ref: from,
        })),
        plugins: resolved.plugins.map(({ from, ...plugin }) => ({
          ...plugin,
          ref: from,
        })),
        mcpServers: servers ?? [],
      },
    };
  } catch (error) {
    signal.throwIfAborted();
    return refused(unpreparedReason(error));
  }
}
