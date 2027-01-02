import { createHash } from 'node:crypto';
import { usesPersonalTurnHost } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  AgentDefinitionsAccess,
  AgentDefinitionsStore,
} from '@canopy/core-runtime/node/agent/definitions';
import {
  AGENT_MODEL_PREFIX,
  isAgentDefaultBaseModel,
  parseAgentRouteModelId,
} from '@canopy/protocol/agents';
import type { CoreAgentDefinition } from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { daemonProviderOfModel } from './agent-provider-turn-harness';
import {
  missesGatewayRead,
  sameChatModel,
  type DaemonGatewayModels,
} from './chat-turn-gateway-models';
import type { OrganizationAgentCheck } from './organization-layer';
import {
  createDaemonPreferenceModelFacts,
  isOllamaModel,
} from './preference-model-facts';

export type TurnAgentPicks = CoreAgentDefinition['pluginSelections'];

export interface TurnAgent {
  readonly name: string;
  readonly model: string;
  readonly harness:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'opencode'
    | 'antigravity';
  readonly instructions: string;
  readonly picks: TurnAgentPicks;
  readonly moved: boolean;
  readonly version: string;
}

export interface AgentTurn {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
}

export interface TurnAgentRead {
  readonly cowork?: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly executionContext?: string | undefined;
  readonly ranOn?: string | undefined;
  readonly unproven?: true | undefined;
  readonly ollamaHarness?: string | undefined;
}

export interface DaemonTurnAgents {
  saved(model: string): TurnAgent | undefined;
  start(
    turn: AgentTurn,
    model: string,
    read?: TurnAgentRead,
  ): Promise<TurnAgent | undefined>;
  ofTurn(
    turn: AgentTurn,
    model: string,
    read?: TurnAgentRead,
  ): Promise<TurnAgent | undefined>;
  refresh(): Promise<void>;
}

export const isAgentModelId = (model: string): boolean =>
  model.startsWith(AGENT_MODEL_PREFIX);

const modelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});

const agentIdOf = (model: string): string =>
  parseAgentRouteModelId(model)?.agentId ?? model;

type RunModel = Pick<TurnAgent, 'model' | 'harness'>;
type AgentFault =
  | 'refused'
  | 'unchecked'
  | 'gateway_unconfirmed'
  | 'gateway_unread';

export class TurnAgentRefusedError extends CanopyOperationError {
  constructor(
    readonly fault: AgentFault,
    message: string,
    cause?: unknown,
    readonly missesRead = false,
  ) {
    super(
      {
        kind: fault === 'refused' ? 'failed_precondition' : 'unavailable',
        message,
        retry: { kind: fault === 'refused' ? 'never' : 'same_request' },
      },
      cause === undefined ? undefined : { cause },
    );
  }
}

const refused = (message: string, cause?: unknown): TurnAgentRefusedError =>
  new TurnAgentRefusedError('refused', message, cause);

const cannotRunOn = (agentName: string, model: string): string =>
  `Agent "${agentName}" can't run on model "${model}" here. Choose another model.`;

const HARNESS_NAMES = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  opencode: 'OpenCode',
  antigravity: 'Google',
} as const;

export const agentLeftChat = (
  { model, harness }: TurnAgent,
  runsOn: string | null | undefined,
  savedProvider: string | undefined,
): boolean =>
  (runsOn != null && runsOn !== harness) ||
  (savedProvider !== undefined &&
    (savedProvider === 'ollama') !== isOllamaModel(model));

export const agentOnOtherHarness = ({ name, harness }: TurnAgent): string =>
  `Agent "${name}" now runs on ${HARNESS_NAMES[harness]}, but this chat doesn't. Choose the Agent again or choose another model.`;

export function nativeModel(named: string): RunModel | undefined {
  const model = modelFacts.resolveKnownModel(named);
  const harness = model && modelFacts.executionHarness(model);
  return model && (harness === 'claude' || harness === 'codex')
    ? { model, harness }
    : undefined;
}

export const nativeModelHarness = (
  model: string,
): RunModel['harness'] | undefined => nativeModel(model)?.harness;

function installedPicks({
  bundleIds = [],
  unresolvedCapabilities: _missing,
  ...picks
}: TurnAgentPicks): TurnAgentPicks {
  void _missing;
  return bundleIds.length === 0
    ? picks
    : {
        ...picks,
        collectionIds: [...new Set([...picks.collectionIds, ...bundleIds])],
      };
}

function runnable(
  model: string,
  definition: CoreAgentDefinition,
  runModel: (named: string) => RunModel | undefined,
  leavesOutMissingPicks = false,
): TurnAgent | string {
  const { name, baseModel, instructions } = definition;
  const picks = leavesOutMissingPicks
    ? installedPicks(definition.pluginSelections)
    : definition.pluginSelections;
  if (picks.bundleIds?.length || picks.unresolvedCapabilities?.length)
    return `Agent "${name}" has skills or plugins that can't be used in background turns. Edit the Agent or choose another model.`;
  const override = parseAgentRouteModelId(model)?.baseModel;
  if (override === undefined && isAgentDefaultBaseModel(baseModel))
    return `Agent "${name}" uses the default model, but this chat has no model yet. Choose the Agent again or choose another model.`;
  const chosen = override ?? baseModel;
  const runs = runModel(chosen);
  if (!runs) return cannotRunOn(name, chosen);
  return {
    name,
    ...runs,
    instructions,
    picks,
    moved: override !== undefined,
    version: createHash('sha256')
      .update(JSON.stringify([definition.id, instructions]))
      .digest('hex'),
  };
}

const PINNED_TURNS_MAX = 1024;

export function createDaemonTurnAgents(options: {
  readonly store: () => Pick<AgentDefinitionsStore, 'list'>;
  readonly access: () => Pick<AgentDefinitionsAccess, 'get'> | undefined;
  readonly organizationAllows: OrganizationAgentCheck;
  readonly gatewayModels?: DaemonGatewayModels;
}): DaemonTurnAgents {
  const { gatewayModels } = options;
  let known: ReadonlyMap<string, CoreAgentDefinition> = new Map();
  let latest = 0;
  const pinned = new Map<
    string,
    { readonly model: string; readonly agent: TurnAgent }
  >();

  const lastRunModel = (named: string): RunModel | undefined => {
    const harness = gatewayModels?.harnessOf(named);
    return nativeModel(named) ?? (harness && { model: named, harness });
  };

  const readRunModel = async (
    { scope }: AgentTurn,
    { name: agentName, baseModel }: CoreAgentDefinition,
    override: string | undefined,
    { cowork, executionContext, ranOn, unproven, ollamaHarness }: TurnAgentRead,
  ): Promise<RunModel | 'unread' | undefined> => {
    const named = override ?? baseModel;
    if (cowork) {
      const harness = daemonProviderOfModel(named);
      if (harness === 'antigravity' && !override) return undefined;
      if (usesPersonalTurnHost(harness)) return { model: named, harness };
    }
    if (isOllamaModel(named))
      return ollamaHarness === 'claude' || ollamaHarness === 'codex'
        ? { model: named, harness: ollamaHarness }
        : undefined;
    const native = nativeModel(named);
    if (native || !gatewayModels || isAgentDefaultBaseModel(named))
      return native;
    const read = await gatewayModels.resolve(
      ranOn !== undefined && sameChatModel(named, ranOn) ? ranOn : named,
      { scope, ...(executionContext !== undefined && { executionContext }) },
    );
    if (unproven && read.kind === 'organization' && read.model !== named)
      throw new TurnAgentRefusedError(
        'gateway_unconfirmed',
        `Couldn't tell which organization's AI gateway Agent "${agentName}" was using, so it didn't continue. Choose the Agent again, then try again.`,
      );
    const unread =
      (read.kind === 'unconfirmed' || read.kind === 'organization') &&
      read.unread === true;
    if (read.kind === 'unconfirmed' || unread)
      throw new TurnAgentRefusedError(
        unread ? 'gateway_unread' : 'gateway_unconfirmed',
        `Couldn't check the AI gateway for Agent "${agentName}". Try again, or choose another model.`,
        undefined,
        missesGatewayRead(read),
      );
    if (read.kind !== 'other' && read.harness !== undefined)
      return { model: read.model, harness: read.harness };
    return missesGatewayRead(read) ? 'unread' : undefined;
  };

  const definitionFor = async (
    { scope: { projectId } }: AgentTurn,
    id: string,
    signal: AbortSignal | undefined,
  ): Promise<CoreAgentDefinition> => {
    const shown = `Agent "${known.get(id)?.name ?? id}"`;
    const unchecked = (cause?: unknown): TurnAgentRefusedError =>
      new TurnAgentRefusedError(
        'unchecked',
        `Couldn't check whether ${shown} can be used here. Try again, or choose another model.`,
        cause,
      );
    const access = options.access();
    if (!access) throw unchecked();
    const { agent } = await access
      .get({ id, projectId }, signal)
      .catch((error: unknown) => {
        signal?.throwIfAborted();
        throw error instanceof CanopyOperationError &&
          error.payload.retry.kind === 'never'
          ? refused(
              `${shown} isn't available to you here. Choose another model.`,
              error,
            )
          : unchecked(error);
      });
    if (!agent)
      throw refused(
        `${shown} isn't on this computer. Open Agents to create or import it, or choose another model.`,
      );
    const allowed = await options
      .organizationAllows(projectId, agent.id)
      .catch((error: unknown) => {
        signal?.throwIfAborted();
        throw unchecked(error);
      });
    if (!allowed)
      throw refused(
        `Agent "${agent.name}" isn't available in this project. Choose another model.`,
      );
    return agent;
  };

  const keyOf = ({ scope, chatId, messageId }: AgentTurn): string =>
    JSON.stringify([scope.projectId, scope.worktreeId, chatId, messageId]);

  const pin = (key: string, model: string, agent: TurnAgent): TurnAgent => {
    pinned.delete(key);
    pinned.set(key, { model, agent });
    for (const oldest of pinned.keys()) {
      if (pinned.size <= PINNED_TURNS_MAX) break;
      pinned.delete(oldest);
    }
    return agent;
  };

  const saved = (model: string): TurnAgent | undefined => {
    const definition = known.get(agentIdOf(model));
    const agent = definition && runnable(model, definition, lastRunModel);
    return typeof agent === 'object' ? agent : undefined;
  };

  const start: DaemonTurnAgents['start'] = async (turn, model, read = {}) => {
    if (!isAgentModelId(model)) return undefined;
    const key = keyOf(turn);
    pinned.delete(key);
    const definition = await definitionFor(turn, agentIdOf(model), read.signal);
    const route = parseAgentRouteModelId(model);
    const runs = await readRunModel(turn, definition, route?.baseModel, read);
    const agent = runnable(
      model,
      definition,
      (named) => {
        if (runs !== 'unread') return runs;
        throw new TurnAgentRefusedError(
          'refused',
          cannotRunOn(definition.name, named),
          undefined,
          true,
        );
      },
      turn.scope.projectId === PIPELINE_EDITOR_PROJECT_ID && route === null,
    );
    if (typeof agent === 'string') throw refused(agent);
    return pin(key, model, agent);
  };

  return {
    start,
    ofTurn: (turn, model, read) => {
      const key = keyOf(turn);
      const held = pinned.get(key);
      return held?.model === model
        ? Promise.resolve(pin(key, model, held.agent))
        : start(turn, model, read);
    },
    saved,
    refresh: async () => {
      latest += 1;
      const own = latest;
      const rows = await options.store().list();
      if (
        rows.some(
          ({ baseModel }) =>
            !isAgentDefaultBaseModel(baseModel) && !nativeModel(baseModel),
        )
      )
        await gatewayModels?.refresh();
      if (own === latest) known = new Map(rows.map((row) => [row.id, row]));
    },
  };
}
