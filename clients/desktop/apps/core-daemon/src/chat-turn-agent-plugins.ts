import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CollectionStore } from '@canopy/core-runtime/node/catalog/collection-store';
import type { WorkerAgentTurnCapabilities } from '@canopy/protocol/canopy-core';
import type { TurnAgent, TurnAgentPicks } from './chat-turn-agents';
import type { createDaemonInvocableInventory } from './invocable-inventory';

type DisabledPolicy = Awaited<
  ReturnType<
    ReturnType<typeof createDaemonInvocableInventory>['readDisabledPolicy']
  >
>;

export interface TurnAgentPluginPorts {
  readonly collections: Pick<CollectionStore, 'readConfig'>;
  readonly readDisabledPolicy: () => Promise<DisabledPolicy>;
}

type Picked = Pick<TurnAgentPicks, 'skillRefs' | 'pluginRefs'>;

async function pickedBy(
  { collectionIds, skillRefs, pluginRefs }: TurnAgentPicks,
  { collections, readDisabledPolicy }: TurnAgentPluginPorts,
): Promise<Picked> {
  const policy = await readDisabledPolicy();
  const members = await Promise.all(
    collectionIds
      .filter(
        (collectionId) =>
          !policy.isDisabled({ kind: 'collection', collectionId }),
      )
      .map(async (id) => {
        const { read } = await collections.readConfig(id, false);
        if (read.status !== 'found')
          throw new Error('A collection could not be read.');
        return read.collection;
      }),
  );
  return {
    skillRefs: [
      ...skillRefs,
      ...members.flatMap(({ skills }) => skills),
    ].filter(
      ({ sourceId, skillName }) =>
        !policy.isDisabled({ kind: 'skill', sourceId, skillName }),
    ),
    pluginRefs: [
      ...pluginRefs,
      ...members.flatMap(({ plugins }) => plugins),
    ].filter(
      ({ marketplaceId, pluginName }) =>
        !policy.isDisabled({ kind: 'plugin', marketplaceId, pluginName }),
    ),
  };
}

const sameName = (one: string, other: string): boolean =>
  one.toLowerCase() === other.toLowerCase();

async function pluginFault(
  { picks, harness }: TurnAgent,
  sources: Pick<WorkerAgentTurnCapabilities, 'skills' | 'plugins'>,
  ports: TurnAgentPluginPorts,
): Promise<string | undefined> {
  const { skillRefs, pluginRefs } = await pickedBy(picks, ports);
  for (const { skillName } of skillRefs) {
    const skill = sources.skills.find(({ name }) => name === skillName);
    if (
      !skill ||
      !(await readFile(join(skill.sourceDir, 'SKILL.md'), 'utf8')).trim()
    )
      return 'A selected skill is missing or unreadable.';
  }
  if (pluginRefs.length === 0) return undefined;
  const { agentPluginFolderIncompatibility } =
    await import('./agent-host-in-process');
  for (const { marketplaceId, pluginName } of pluginRefs) {
    const plugin = sources.plugins.find(
      (each) =>
        each.marketplaceId === marketplaceId &&
        sameName(each.pluginName, pluginName),
    );
    if (!plugin)
      return 'A selected plugin is missing or unavailable for this harness.';
    const { path: pluginPath, provider } = plugin;
    const fault = await agentPluginFolderIncompatibility(
      { pluginPath, provider },
      harness,
    );
    if (fault) return fault;
  }
  return undefined;
}

export async function movedAgentRefusal(
  agent: TurnAgent,
  sources: Pick<WorkerAgentTurnCapabilities, 'skills' | 'plugins'>,
  ports: TurnAgentPluginPorts | undefined,
): Promise<string | undefined> {
  if (!agent.moved) return undefined;
  const fault = ports
    ? await pluginFault(agent, sources, ports).catch(
        () => 'Some selected resources are missing or could not be read.',
      )
    : 'Its skills and plugins could not be checked.';
  return (
    fault &&
    `Agent "${agent.name}" can't run on model "${agent.model}": ${fault} Choose another model or edit the Agent.`
  );
}
