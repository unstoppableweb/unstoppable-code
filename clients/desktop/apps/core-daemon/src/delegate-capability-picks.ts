import { createHash } from 'node:crypto';
import {
  EMPTY_CAPABILITY_OVERLAY_HASH,
  summarizeDelegationCapabilities,
  type DelegationCapabilityGrant,
} from '@canopy/core-runtime/node/chat/delegation/capability-grant';
import type { WorkerAgentTurnCapabilities } from '@canopy/protocol/canopy-core';
import type {
  AgentDelegationSpawnRequest,
  DelegationCapabilityKind,
} from '@canopy/protocol/delegation';

export interface TurnCapabilityItem {
  readonly id: string;
  readonly kind: DelegationCapabilityKind;
  readonly name: string;
}

type Sources = Pick<WorkerAgentTurnCapabilities, 'plugins' | 'skills'> & {
  readonly mcpServers?: readonly { readonly name: string }[];
};

const itemId = (kind: DelegationCapabilityKind, ...key: string[]): string =>
  `deferred:v1:${createHash('sha256')
    .update(JSON.stringify([kind, ...key]))
    .digest('base64url')}`;

export const pluginItemId = ({
  marketplaceId,
  pluginName,
}: Pick<Sources['plugins'][number], 'marketplaceId' | 'pluginName'>): string =>
  itemId('plugin', marketplaceId, pluginName);
export const skillItemId = ({ name }: { readonly name: string }): string =>
  itemId('skill', name);
export const mcpItemId = ({ name }: { readonly name: string }): string =>
  itemId('mcp', name);

export function turnCapabilityItems({
  plugins,
  skills,
  mcpServers = [],
}: Sources): TurnCapabilityItem[] {
  return [
    ...plugins.map((plugin) => ({
      id: pluginItemId(plugin),
      kind: 'plugin' as const,
      name: plugin.pluginName,
    })),
    ...skills.map((skill) => ({
      id: skillItemId(skill),
      kind: 'skill' as const,
      name: skill.name,
    })),
    ...mcpServers.map((server) => ({
      id: mcpItemId(server),
      kind: 'mcp' as const,
      name: server.name,
    })),
  ];
}

type Items = Pick<WorkerAgentTurnCapabilities, 'plugins' | 'skills'>;

export function turnItemSources({ plugins, skills }: Items): {
  plugin(
    plugin: Pick<Items['plugins'][number], 'marketplaceId' | 'pluginName'>,
  ): readonly string[];
  skill(skill: Items['skills'][number]): readonly string[];
} {
  const held = new Set(plugins.map(pluginItemId));
  const skillsOf = new Map<string, string[]>();
  const byFolder = new Map<string, string>();
  for (const skill of skills) {
    const id = skillItemId(skill);
    byFolder.set(skill.sourceDir, id);
    if (!skill.plugin) continue;
    const source = pluginItemId(skill.plugin);
    skillsOf.set(source, [...(skillsOf.get(source) ?? []), id]);
  }
  return {
    plugin: (plugin) => {
      const id = pluginItemId(plugin);
      return held.has(id) ? [id] : (skillsOf.get(id) ?? []);
    },
    skill: ({ sourceDir, plugin }) => {
      const own = byFolder.get(sourceDir);
      if (own !== undefined) return [own];
      const source = plugin && pluginItemId(plugin);
      return source !== undefined && held.has(source) ? [source] : [];
    },
  };
}

type SummaryItem = Parameters<
  typeof summarizeDelegationCapabilities
>[0]['items'][number];

type Asked = Pick<
  AgentDelegationSpawnRequest,
  'inheritCapabilities' | 'capabilities'
>;

export type DelegateCapabilityPicks =
  | { readonly ok: true; readonly grant: DelegationCapabilityGrant }
  | { readonly ok: false; readonly unknown: string }
  | { readonly ok: false; readonly notHeld: readonly TurnCapabilityItem[] };

export function delegateCapabilityPicks(
  offered: readonly TurnCapabilityItem[],
  { inheritCapabilities, capabilities = [] }: Asked,
  ofAgent: readonly TurnCapabilityItem[] = [],
  agentsOwn: readonly Omit<TurnCapabilityItem, 'id'>[] = [],
): DelegateCapabilityPicks {
  const inherit = inheritCapabilities !== false;
  const unknown = capabilities.find(
    (id) => !offered.some((item) => item.id === id),
  );
  if (unknown !== undefined) return { ok: false, unknown };
  const notHeld = ofAgent.filter(
    ({ id }) => !offered.some((item) => item.id === id),
  );
  if (notHeld.length > 0) return { ok: false, notHeld };
  const agents = new Set(ofAgent.map(({ id }) => id));
  const explicit = [...new Set(capabilities)];
  return {
    ok: true,
    grant: {
      inherit,
      explicit,
      discovery: false,
      loaded: [],
      skipped: [],
      overlayHash: EMPTY_CAPABILITY_OVERLAY_HASH,
      summary: summarizeDelegationCapabilities({
        inherit,
        discovery: false,
        items: [
          ...agentsOwn.map(({ kind, name }) => ({
            kind,
            name,
            source: 'agent' as const,
          })),
          ...offered
            .filter(
              ({ id }) => inherit || explicit.includes(id) || agents.has(id),
            )
            .map(({ id, kind, name }): SummaryItem => ({
              kind,
              name,
              source: explicit.includes(id)
                ? 'explicit'
                : agents.has(id)
                  ? 'agent'
                  : 'inherited',
            })),
        ],
        skipped: [],
      }),
    },
  };
}
