import { createHash } from 'node:crypto';
import type { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import {
  WorkerAgentDelegateItemsRequestSchema,
  type WorkerAgentDelegateItem,
  type WorkerAgentDelegateItemRef,
  type WorkerAgentDelegateItems,
  type WorkerAgentDelegateItemsRequest,
  type WorkerAgentTurnCapabilities,
} from '@canopy/protocol/canopy-core';
import {
  mcpItemId,
  skillItemId,
  turnCapabilityItems,
  turnItemSources,
  type TurnCapabilityItem,
} from './delegate-capability-picks';

export type AgentItemsRequest = Omit<WorkerAgentDelegateItemsRequest, 'kind'>;
export type AskAgentItems = (
  request: AgentItemsRequest,
  signal: AbortSignal,
) => Promise<WorkerAgentDelegateItems | undefined>;

export interface NamedAgentItem {
  readonly kind: string;
  readonly name: string;
}

export interface AgentItems {
  readonly all: readonly WorkerAgentDelegateItem[];
  readonly held: readonly TurnCapabilityItem[];
  readonly extras: readonly WorkerAgentDelegateItem[];
  readonly leftOut: readonly NamedAgentItem[];
}

const DEADLINE_MS = 60_000;
const UNANSWERED =
  "The app didn't say what this Agent uses, so the delegate didn't start. Open the app, then try again.";

const refusedWith = (reason: string): WorkerAgentDelegateItems => ({
  items: [],
  leftOut: [],
  unprepared: [reason],
});

export async function raiseDaemonAgentItems(
  broker: Pick<
    AgentHostRequestBroker,
    'ownerSubscribed' | 'ownerListsDelegateItems' | 'onOwnerLost' | 'raise'
  >,
  request: AgentItemsRequest,
  signal: AbortSignal,
): Promise<WorkerAgentDelegateItems | undefined> {
  if (!broker.ownerSubscribed()) return refusedWith(UNANSWERED);
  if (!broker.ownerListsDelegateItems()) return undefined;
  const parsed = WorkerAgentDelegateItemsRequestSchema.safeParse({
    kind: 'owner.delegate.agentItems',
    ...request,
  });
  if (!parsed.success) return refusedWith("This Agent's picks can't be read.");
  const lost = new AbortController();
  const unsubscribe = broker.onOwnerLost(() => lost.abort());
  try {
    const result = await broker.raise(
      parsed.data,
      AbortSignal.any([signal, lost.signal]),
      { deadlineMs: DEADLINE_MS },
    );
    if (result.status === 'delegate.agentItems') return result.answer;
    return refusedWith(
      result.status === 'failure' ? result.message : UNANSWERED,
    );
  } catch {
    signal.throwIfAborted();
    return refusedWith(UNANSWERED);
  } finally {
    unsubscribe();
  }
}

export const agentItemKey = (ref: WorkerAgentDelegateItemRef): string => {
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

const itemKinds = { skill: 'skill', plugin: 'plugin', mcp: 'MCP server' };
export const namedAgentItem = ({
  ref,
  name,
}: Pick<WorkerAgentDelegateItem, 'ref' | 'name'>): NamedAgentItem => ({
  kind: itemKinds[ref.kind],
  name,
});

export const agentItemsDigest = (
  items: readonly WorkerAgentDelegateItem[],
): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        items
          .map(({ ref, servers }) =>
            JSON.stringify([
              agentItemKey(ref),
              servers.flatMap(({ digests }) => digests).sort(),
            ]),
          )
          .sort(),
      ),
    )
    .digest('hex');

type Server = WorkerAgentDelegateItem['servers'][number];
const isServer = (name: string, { digests }: Server): boolean =>
  digests.some((digest) => name.endsWith(`--${digest}`));

export function splitAgentItems(
  own: WorkerAgentTurnCapabilities,
  { items, leftOut }: Pick<WorkerAgentDelegateItems, 'items' | 'leftOut'>,
): AgentItems {
  const sources = turnItemSources(own);
  const known = new Map(
    turnCapabilityItems(own).map((item) => [item.id, item]),
  );
  const serverIds = (servers: readonly Server[]): string[] =>
    (own.mcpServers ?? []).flatMap((server) =>
      servers.some((each) => isServer(server.name, each))
        ? [mcpItemId(server)]
        : [],
    );
  const heldAs = ({
    ref,
    name,
    inChat,
    servers,
  }: WorkerAgentDelegateItem): string[] => {
    if (ref.kind === 'mcp') return serverIds(servers);
    if (!inChat) return [];
    const ids =
      ref.kind === 'skill'
        ? [skillItemId({ name })].filter((id) => known.has(id))
        : sources.plugin({
            marketplaceId: ref.marketplaceId,
            pluginName: name,
          });
    return ids.length > 0 ? [...ids, ...serverIds(servers)] : [];
  };
  const held = new Map<string, TurnCapabilityItem>();
  const extras: WorkerAgentDelegateItem[] = [];
  for (const item of items) {
    const ids = heldAs(item);
    if (ids.length === 0) extras.push(item);
    for (const id of ids) {
      const found = known.get(id);
      if (found) held.set(id, found);
    }
  }
  return { all: items, held: [...held.values()], extras, leftOut };
}

export function agentItemsNotLoaded(
  wanted: readonly WorkerAgentDelegateItem[],
  {
    skills,
    plugins,
    mcpServers = [],
  }: NonNullable<WorkerAgentDelegateItems['loaded']>,
): boolean {
  const keys = new Set(wanted.map(({ ref }) => agentItemKey(ref)));
  const found = [...skills, ...plugins].map(({ ref }) => agentItemKey(ref));
  if (found.some((key) => !keys.has(key))) return true;
  const servers = wanted.flatMap((item) => item.servers);
  const fits = (name: string): Server[] =>
    servers.filter((server) => isServer(name, server));
  if (
    mcpServers.length !== servers.length ||
    new Set(mcpServers.flatMap(({ name }) => fits(name))).size !==
      servers.length ||
    mcpServers.some(({ name }) => fits(name).length !== 1)
  )
    return true;
  return wanted.some(
    (item) =>
      item.servers.length === 0 && !found.includes(agentItemKey(item.ref)),
  );
}
