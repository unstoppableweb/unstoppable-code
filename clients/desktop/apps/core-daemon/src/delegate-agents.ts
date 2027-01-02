import { createHash } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { ResolvedAgentRouteSnapshot } from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type { StoredAgentAccess } from '@canopy/core-runtime/node/agent/sharing';
import {
  AGENT_MODEL_PREFIX,
  appendAgentInstructions,
  isAgentDefaultBaseModel,
  parseAgentRouteModelId,
} from '@canopy/protocol/agents';
import type {
  CoreAgentDefinition,
  CoreAgentPluginSelections,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { AgentDelegationError } from '@canopy/protocol/delegation';
import { AgentTurnUnpreparedError } from './agent-turn-capabilities';
import { agentItemsDigest, type AgentItems } from './delegate-agent-items';
import {
  pluginItemId,
  skillItemId,
  type TurnCapabilityItem,
} from './delegate-capability-picks';
import {
  daemonChildAgentOwnItems,
  type DaemonChildModel,
} from './delegated-child-policy';

export const DELEGATE_AGENT_UNCHECKED =
  "Whether this chat may use that Agent couldn't be checked, so the delegate didn't start. Try again.";
export const DELEGATE_AGENT_UNAVAILABLE =
  "That Agent isn't available in this chat. List delegates with includeModels: true to see the Agents you can use.";

const LIST_WAIT_MS = 3_000;
const HASH = /^[a-f0-9]{64}$/;

export interface DelegateAgent {
  readonly name: string;
  readonly model: DaemonChildModel;
  readonly overlay: NonNullable<ResolvedAgentRouteSnapshot['agentOverlay']>;
  readonly picked: readonly TurnCapabilityItem[];
  readonly own?: {
    readonly items: AgentItems;
    readonly selections: CoreAgentPluginSelections;
  };
}

export type ExpandAgent = (
  selections: CoreAgentPluginSelections,
  provider: DaemonChildModel['harness'],
  signal: AbortSignal,
) => Promise<AgentItems | undefined>;

export type DelegateAgentOutcome =
  | { readonly ok: true; readonly value: DelegateAgent }
  | { readonly ok: false; readonly error: AgentDelegationError };

export interface DelegateAgentList {
  readonly agents: readonly {
    readonly agentId: string;
    readonly label: string;
    readonly ownModel: string | undefined;
  }[];
  readonly truncated: boolean;
}

export interface DelegateAgents {
  resolve(
    modelId: string,
    scope: WorkerAgentTurnScope,
    signal: AbortSignal,
    startedOn?: string,
    expand?: ExpandAgent,
  ): Promise<DelegateAgentOutcome>;
  list(scope: WorkerAgentTurnScope): Promise<DelegateAgentList>;
}

export interface DelegateAgentsOptions {
  readonly access: () => Pick<StoredAgentAccess, 'get' | 'list'> | undefined;
  readonly allowed: (
    scope: WorkerAgentTurnScope,
    agentId: string,
  ) => Promise<boolean>;
  readonly model: (modelId: string) => DaemonChildModel | undefined;
  readonly defaultModel?: (
    scope: WorkerAgentTurnScope,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  readonly names?: (
    kind: 'MCP server' | 'collection',
    signal: AbortSignal,
  ) => Promise<ReadonlyMap<string, string>>;
}

export const isDelegateAgent = (modelId: string): boolean =>
  modelId.startsWith(AGENT_MODEL_PREFIX);

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const refused = (message: string, retryable = false): DelegateAgentOutcome => ({
  ok: false,
  error: { code: 'capability_unavailable', message, retryable },
});

const wasDenied = (error: unknown): boolean =>
  error instanceof CanopyOperationError &&
  Reflect.get(Object(error.payload.details), 'access') === 'denied';

const picksAny = ({
  collectionIds,
  bundleIds = [],
  skillRefs,
  pluginRefs,
  mcpServerRefs = [],
}: CoreAgentPluginSelections): boolean =>
  [collectionIds, bundleIds, skillRefs, pluginRefs, mcpServerRefs].some(
    ({ length }) => length > 0,
  );

type OwnItemNames = NonNullable<DelegateAgentsOptions['names']>;

async function ownItems(
  { pluginSelections: picks }: CoreAgentDefinition,
  names: OwnItemNames | undefined,
  signal: AbortSignal,
): Promise<{ readonly kind: string; readonly name: string }[]> {
  const named = async (
    kind: Parameters<OwnItemNames>[0],
    ids: readonly string[],
  ): Promise<{ readonly kind: string; readonly name: string }[]> => {
    if (ids.length === 0) return [];
    const known = await names?.(kind, signal).catch(() => undefined);
    signal.throwIfAborted();
    return [...new Set(ids)].map((id) => ({
      kind,
      name: known?.get(id) ?? id,
    }));
  };
  const servers = picks.mcpServerRefs ?? [];
  return [
    ...(await named(
      'MCP server',
      servers.map(({ serverId }) => serverId),
    )),
    ...(await named('collection', [
      ...picks.collectionIds,
      ...(picks.bundleIds ?? []),
    ])),
    ...(picks.unresolvedCapabilities ?? []).map(({ kind, name }) => ({
      kind: `not installed ${kind === 'mcp' ? 'MCP server' : kind}`,
      name,
    })),
  ];
}

export function createDelegateAgents({
  access,
  allowed,
  model: childModel,
  defaultModel,
  names,
}: DelegateAgentsOptions): DelegateAgents {
  const described = async (
    definition: CoreAgentDefinition,
    base: string | undefined,
    signal: AbortSignal,
    expand: ExpandAgent | undefined,
  ): Promise<DelegateAgentOutcome> => {
    const { id, name, instructions, contentHash, updatedAt } = definition;
    const chooseModel = `Name one with it, as in ${id}@<model>.`;
    if (base === undefined)
      return refused(
        `The Agent "${name}" uses the default model, which couldn't be looked up. Try again. ${chooseModel}`,
        true,
      );
    const model = childModel(base);
    if (!model)
      return refused(
        `The model of the Agent "${name}" can't run as a delegate. ${chooseModel}`,
      );
    const { pluginSelections: selections } = definition;
    const { pluginRefs, skillRefs } = selections;
    const missing = selections.unresolvedCapabilities?.length ?? 0;
    const items =
      missing === 0 && picksAny(selections)
        ? await expand?.(selections, model.harness, signal).catch(
            (error: unknown) => {
              signal.throwIfAborted();
              return error instanceof AgentTurnUnpreparedError
                ? error.reasons.join(' ')
                : DELEGATE_AGENT_UNCHECKED;
            },
          )
        : undefined;
    if (typeof items === 'string')
      return refused(`The Agent "${name}" can't be prepared. ${items}`, true);
    if (!items) {
      const own = await ownItems(definition, names, signal);
      if (own.length > 0) return refused(daemonChildAgentOwnItems(name, own));
    }
    const picked: readonly TurnCapabilityItem[] = items?.held ?? [
      ...pluginRefs.map((ref) => ({
        id: pluginItemId(ref),
        kind: 'plugin' as const,
        name: ref.pluginName,
      })),
      ...skillRefs.map(({ skillName }) => ({
        id: skillItemId({ name: skillName }),
        kind: 'skill' as const,
        name: skillName,
      })),
    ];
    const projection = items
      ? agentItemsDigest(items.all)
      : digest(picked.map((item) => item.id).sort());
    const prompt = appendAgentInstructions(undefined, instructions);
    const artifactId = digest([
      'daemon-agent',
      id,
      model.runtimeModelId,
      prompt ?? null,
      projection,
    ]);
    return {
      ok: true,
      value: {
        name,
        model,
        picked,
        ...(items && { own: { items, selections } }),
        overlay: {
          agentDefinitionId: id,
          agentDefinitionRevision: updatedAt,
          agentDefinitionHash:
            contentHash !== undefined && HASH.test(contentHash)
              ? contentHash
              : digest([name, definition.baseModel, instructions, projection]),
          pluginProjectionHash: projection,
          ...(prompt !== undefined && { systemPromptAppend: prompt }),
          artifact: { artifactId, formatVersion: 2, manifestHash: artifactId },
        },
      },
    };
  };

  return {
    resolve: async (selected, scope, signal, startedOn, expand) => {
      const checks = access();
      if (!checks) return refused(DELEGATE_AGENT_UNCHECKED, true);
      const route = parseAgentRouteModelId(selected);
      const id = route?.agentId ?? selected;
      try {
        const { agent } = await checks.get(
          { id, projectId: scope.workspaceId, recordMissingReceipt: false },
          signal,
        );
        if (!agent || !(await allowed(scope, id)))
          return refused(DELEGATE_AGENT_UNAVAILABLE);
        const base = route?.baseModel ?? agent.baseModel;
        return await described(
          agent,
          isAgentDefaultBaseModel(base)
            ? (startedOn ??
                (await defaultModel?.(scope, signal).catch(() => undefined)))
            : base,
          signal,
          expand,
        );
      } catch (error) {
        signal.throwIfAborted();
        return wasDenied(error)
          ? refused(DELEGATE_AGENT_UNAVAILABLE)
          : refused(DELEGATE_AGENT_UNCHECKED, true);
      }
    },
    list: async (scope) => {
      const found = await access()?.list(
        undefined,
        AbortSignal.timeout(LIST_WAIT_MS),
      );
      const rows = await Promise.all(
        (found?.allowed ?? []).map(async ({ agent }) =>
          (await allowed(scope, agent.id).catch(() => false))
            ? [
                {
                  agentId: agent.id,
                  label: agent.name,
                  ownModel: childModel(agent.baseModel)?.runtimeModelId,
                },
              ]
            : [],
        ),
      );
      return {
        agents: rows.flat(),
        truncated: !found || found.unchecked.length > 0,
      };
    },
  };
}
