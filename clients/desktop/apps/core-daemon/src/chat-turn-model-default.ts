import { untilCallAborted } from '@canopy/core-runtime';
import {
  modelDefaultsScope,
  readModelDefaults,
} from '@canopy/core-runtime/node/preferences/domain';
import { runsBotAgentInWorker } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import {
  CORE_CHAT_TURN_LAUNCH_PROVIDERS,
  WORKER_AGENT_HARNESSES,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentHarness,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentOwnerModelHarness,
  type WorkerAgentOwnerModelStoredProvider,
} from '@canopy/protocol/canopy-core';
import { AGENT_MODEL_PREFIX } from '@canopy/protocol/agents';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { laneSubstitutedProvider } from '@canopy/protocol/models';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { daemonRunsHarness } from './agent-provider-turn-harness';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import { isOllamaTurn } from './chat-turn-provider';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';

export const TURN_MODEL_DEFAULT_MS = 15_000;

export const AGENT_MODEL_UNSERVED_MESSAGE =
  "This chat's agent can't run in the background yet, because its instructions and plugins would be left out. Choose another model, then send again.";

export const namesAgentModel = (model: string): boolean =>
  model.startsWith(AGENT_MODEL_PREFIX);

const daemonModelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});
const DAEMON_MODEL_CATALOG = {
  modelSource: (model: string): string | undefined =>
    daemonModelFacts.modelSource(model),
  providerForModel: (model: string): string | undefined =>
    daemonModelFacts.provider(model),
};

export type DaemonTurnStoredProvider = WorkerAgentOwnerModelStoredProvider;

export type DaemonTurnDefaultRefusal =
  | 'provider'
  | 'preferences'
  | 'login'
  | 'model'
  | 'deadline'
  | 'owner';

export type DaemonTurnDefaultAnswer =
  | {
      readonly ok: true;
      readonly model: string;
      readonly provider: WorkerAgentHarness;
      readonly moved: boolean;
    }
  | { readonly ok: false; readonly reason: DaemonTurnDefaultRefusal };

export interface DaemonTurnDefaultRequest {
  readonly workspaceId: string;
  readonly storedProvider: DaemonTurnStoredProvider | null;
  readonly signal?: AbortSignal;
}

export type DaemonTurnDefaultLocalSource = (request: {
  readonly workspaceId: string;
  readonly storedProvider: DaemonTurnStoredProvider | null;
  readonly signal: AbortSignal;
}) => Promise<
  | {
      readonly ok: true;
      readonly model: string;
      readonly provider: WorkerAgentHarness;
    }
  | { readonly ok: false; readonly reason: DaemonTurnDefaultRefusal }
>;

export type DaemonAppTurnDefaultSource = (request: {
  readonly workspaceId: string;
  readonly provider: DaemonTurnStoredProvider | null;
}) => Promise<DaemonTurnDefaultAnswer>;

export interface DaemonTurnModelDefaultRequest {
  readonly workspaceId: string;
  readonly storedProvider?: DaemonTurnStoredProvider | null;
  readonly provider?: WorkerAgentOwnerModelHarness;
  readonly appTurn?: {
    readonly provider: DaemonTurnStoredProvider | null;
  };
  readonly signal?: AbortSignal;
}

export type DaemonTurnModelDefault = (
  request: DaemonTurnModelDefaultRequest,
) => Promise<DaemonTurnDefaultAnswer | string | null>;

export interface DaemonTurnModelDefaultOwner {
  raise(
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
    options?: { deadlineMs?: number },
  ): Promise<WorkerAgentHostResult>;
  connected?(): boolean;
  answersAnyProvider?(): boolean;
}

export interface DaemonTurnModelDefaultConfig {
  readonly deadlineMs?: number;
  readonly local?: DaemonTurnDefaultLocalSource;
  readonly appTurn?: DaemonAppTurnDefaultSource;
  readonly onRefused?: (reason: DaemonTurnDefaultRefusal) => void;
}

const refuse = (reason: DaemonTurnDefaultRefusal): DaemonTurnDefaultAnswer => ({
  ok: false,
  reason,
});

const isHarness = (value: string): value is WorkerAgentHarness =>
  (WORKER_AGENT_HARNESSES as readonly string[]).includes(value);

const nativeOwner = (
  provider: DaemonTurnStoredProvider | null,
): provider is WorkerAgentOwnerModelHarness =>
  provider === 'claude' || provider === 'codex';

export function acceptTurnDefault(
  storedProvider: DaemonTurnStoredProvider | null,
  answer: { readonly model: string; readonly provider: string },
): DaemonTurnDefaultAnswer {
  const model = typeof answer.model === 'string' ? answer.model.trim() : '';
  if (model === '' || model.length > 256) return refuse('model');
  const { provider } = answer;
  if (!isHarness(provider)) return refuse('provider');
  const known = DAEMON_MODEL_CATALOG.providerForModel(model);
  const native = provider === 'claude' || provider === 'codex';
  if (native && known !== undefined && known !== provider)
    return refuse('provider');
  if (storedProvider === null || provider === storedProvider)
    return { ok: true, model, provider, moved: false };
  if (!native) return refuse('provider');
  if (known === undefined) return { ok: true, model, provider, moved: true };
  const moved = laneSubstitutedProvider<string>(
    {
      explicitModel: undefined,
      requestedProviderType: storedProvider,
      selectedModel: model,
    },
    DAEMON_MODEL_CATALOG,
  );
  return moved === provider
    ? { ok: true, model, provider, moved: true }
    : refuse('provider');
}

export function normalizeTurnDefault(
  storedProvider: DaemonTurnStoredProvider | null,
  answer: DaemonTurnDefaultAnswer | string | null,
): DaemonTurnDefaultAnswer {
  if (answer === null) return refuse('model');
  if (typeof answer !== 'string') return answer;
  if (!nativeOwner(storedProvider)) return refuse('provider');
  return acceptTurnDefault(storedProvider, {
    model: answer,
    provider: storedProvider,
  });
}

export interface SavedTurnDefaultOptions {
  readonly readPreferences: () => Promise<
    | Pick<
        PreferencesData,
        | 'defaultChatProvider'
        | 'defaultChatModelByProvider'
        | 'defaultWorktreeProvider'
        | 'defaultWorktreeModelByProvider'
        | 'defaultBotProvider'
        | 'defaultBotModelByProvider'
      >
    | undefined
  >;
  readonly isCoworkProject: (workspaceId: string) => Promise<boolean>;
}

export function createSavedTurnDefault(
  options: SavedTurnDefaultOptions,
): DaemonAppTurnDefaultSource {
  return async ({ workspaceId, provider: asked }) => {
    const preferences = await options.readPreferences().catch(() => undefined);
    if (!preferences) return refuse('preferences');
    const defaults = readModelDefaults(
      preferences,
      modelDefaultsScope({
        coworkProject: await options.isCoworkProject(workspaceId),
      }),
    );
    const bots = isBotProjectId(workspaceId)
      ? preferences.defaultBotModelByProvider
      : undefined;
    const provider =
      asked ?? (bots && preferences.defaultBotProvider) ?? defaults.provider;
    const saved = bots?.[provider] ?? defaults.byProvider[provider];
    return saved
      ? acceptTurnDefault(null, { model: saved.model, provider })
      : refuse('model');
  };
}

export async function resolveDaemonTurnDefault(
  owner: DaemonTurnModelDefaultOwner,
  request: DaemonTurnModelDefaultRequest,
  config: DaemonTurnModelDefaultConfig = {},
): Promise<DaemonTurnDefaultAnswer> {
  const answer = await resolveOnce(owner, request, config);
  if (!answer.ok && request.signal?.aborted !== true)
    config.onRefused?.(answer.reason);
  return answer;
}

async function resolveOnce(
  owner: DaemonTurnModelDefaultOwner,
  request: DaemonTurnModelDefaultRequest,
  config: DaemonTurnModelDefaultConfig,
): Promise<DaemonTurnDefaultAnswer> {
  const deadlineMs = config.deadlineMs ?? TURN_MODEL_DEFAULT_MS;
  const storedProvider =
    request.storedProvider !== undefined
      ? request.storedProvider
      : (request.provider ?? null);
  const { workspaceId } = request;
  const timeout = AbortSignal.timeout(deadlineMs);
  const signal = request.signal
    ? AbortSignal.any([request.signal, timeout])
    : timeout;
  const failed = (): DaemonTurnDefaultAnswer =>
    refuse(signal.aborted ? 'deadline' : 'owner');
  if (request.appTurn && config.appTurn) {
    const { provider } = request.appTurn;
    try {
      return await untilCallAborted(
        config.appTurn({ workspaceId, provider }),
        signal,
      );
    } catch {
      return failed();
    }
  }
  if (owner.connected?.() === false && config.local) {
    try {
      const local = await config.local({ workspaceId, storedProvider, signal });
      if (signal.aborted) return refuse('deadline');
      return local.ok ? acceptTurnDefault(storedProvider, local) : local;
    } catch {
      return failed();
    }
  }
  const anyProvider = owner.answersAnyProvider?.() === true;
  let raised: WorkerAgentHostActionRequest;
  if (anyProvider)
    raised = {
      kind: 'owner.model.default',
      workspaceId,
      anyProvider: true,
      ...(storedProvider !== null && { provider: storedProvider }),
    };
  else if (nativeOwner(storedProvider))
    raised = {
      kind: 'owner.model.default',
      workspaceId,
      provider: storedProvider,
    };
  else return refuse('provider');
  let result: WorkerAgentHostResult;
  try {
    result = await owner.raise(raised, signal, { deadlineMs });
  } catch {
    return failed();
  }
  if (result.status !== 'model.default') return refuse('owner');
  if (result.selection === null) return refuse('model');
  if (!anyProvider && result.selection.provider !== storedProvider)
    return refuse('provider');
  return acceptTurnDefault(storedProvider, result.selection);
}

export function createDaemonTurnModelDefault(
  owner: DaemonTurnModelDefaultOwner,
  config: DaemonTurnModelDefaultConfig = {},
): (
  request: DaemonTurnModelDefaultRequest,
) => Promise<DaemonTurnDefaultAnswer> {
  return (request) => resolveDaemonTurnDefault(owner, request, config);
}

export type LaunchDefaultRoute = NonNullable<
  CoreChatTurnLaunchIntent['defaultRoute']
>;

export function storedTurnProvider(
  tab: { readonly providerType?: string } | undefined,
): DaemonTurnStoredProvider | null | undefined {
  const stored = tab?.providerType;
  if (stored === undefined) return null;
  return CORE_CHAT_TURN_LAUNCH_PROVIDERS.find((known) => known === stored);
}

function sentTurnProvider(input: {
  readonly intent: Pick<CoreChatTurnLaunchIntent, 'harness'>;
}): DaemonTurnStoredProvider | null {
  const { providerType, executionHarness } = input.intent.harness ?? {};
  const sent = providerType ?? executionHarness;
  return (
    CORE_CHAT_TURN_LAUNCH_PROVIDERS.find((known) => known === sent) ?? null
  );
}

export function namedLaunchModel(input: {
  readonly tab: { readonly model?: unknown } | undefined;
  readonly intent: Pick<CoreChatTurnLaunchIntent, 'model'>;
  readonly retry: boolean;
}): unknown {
  const named = (value: unknown): unknown =>
    value === '' ? null : (value ?? null);
  const sent = named(input.intent.model.selectedModelId);
  return input.retry ? sent : (sent ?? named(input.tab?.model));
}

function unstoredOllamaRoute(
  tab:
    | { readonly providerType?: string; readonly executionHarness?: string }
    | undefined,
  model: string,
): LaunchDefaultRoute | undefined {
  const agent = tab?.executionHarness;
  return tab?.providerType === undefined &&
    isOllamaTurn({ model }) &&
    (agent === 'claude' || agent === 'codex')
    ? { provider: agent, moved: false }
    : undefined;
}

function unstoredBotRoute(
  tab:
    | { readonly providerType?: string; readonly executionHarness?: string }
    | undefined,
  named: CoreChatTurnLaunchIntent['harness'],
  model: string,
): LaunchDefaultRoute | undefined {
  const agent = named?.executionHarness ?? named?.providerType;
  const storesNoAgent =
    tab?.providerType === undefined ||
    (tab.providerType === 'ollama' &&
      tab.executionHarness === undefined &&
      named?.providerType === 'ollama');
  return storesNoAgent &&
    typeof agent === 'string' &&
    isHarness(agent) &&
    (tab?.executionHarness ?? agent) === agent &&
    runsBotAgentInWorker({ ...named, model })
    ? { provider: agent, moved: false }
    : undefined;
}

export async function chooseLaunchModel(input: {
  readonly workspaceId: string;
  readonly tab:
    | {
        readonly providerType?: string;
        readonly executionHarness?: string;
        readonly model?: unknown;
      }
    | undefined;
  readonly intent: Pick<
    CoreChatTurnLaunchIntent,
    'model' | 'defaultRoute' | 'harness'
  >;
  readonly retry: boolean;
  readonly routeTrusted: boolean;
  readonly hostedByMain?: boolean;
  readonly modelDefault: DaemonTurnModelDefault | undefined;
  readonly signal?: AbortSignal;
}): Promise<
  | {
      readonly ok: true;
      readonly model: string;
      readonly route?: LaunchDefaultRoute;
    }
  | {
      readonly ok: false;
      readonly reason: DaemonTurnDefaultRefusal | 'route' | 'harness';
    }
> {
  const runs: (provider: WorkerAgentHarness, model: string) => boolean =
    input.hostedByMain === true
      ? isHarness
      : isBotProjectId(input.workspaceId)
        ? (executionHarness, model): boolean =>
            runsBotAgentInWorker({ executionHarness, model })
        : runsHere;
  const frozen = input.intent.defaultRoute;
  if (frozen !== undefined && !input.routeTrusted)
    return { ok: false, reason: 'route' };
  const raw = namedLaunchModel(input);
  if (raw !== null) {
    const model = typeof raw === 'string' ? raw.trim() : '';
    if (model === '') return { ok: false, reason: 'model' };
    if (frozen && !runs(frozen.provider, model))
      return { ok: false, reason: 'harness' };
    const route =
      frozen ??
      (input.hostedByMain === true ||
      isWorkflowAssistantProject(input.workspaceId)
        ? undefined
        : (unstoredOllamaRoute(input.tab, model) ??
          (isBotProjectId(input.workspaceId)
            ? unstoredBotRoute(input.tab, input.intent.harness, model)
            : undefined)));
    return { ok: true, model, ...(route && { route }) };
  }
  const storedProvider = storedTurnProvider(input.tab);
  if (storedProvider === undefined) return { ok: false, reason: 'provider' };
  if (storedProvider === 'ollama') return { ok: false, reason: 'harness' };
  if (!input.modelDefault) return { ok: false, reason: 'owner' };
  const answer = normalizeTurnDefault(
    storedProvider,
    await input
      .modelDefault({
        workspaceId: input.workspaceId,
        storedProvider,
        ...(nativeOwner(storedProvider) && { provider: storedProvider }),
        ...(input.hostedByMain === true && {
          appTurn: { provider: storedProvider ?? sentTurnProvider(input) },
        }),
        ...(input.signal && { signal: input.signal }),
      })
      .catch(() => null),
  );
  if (!answer.ok) return answer;
  if (!runs(answer.provider, answer.model))
    return { ok: false, reason: 'harness' };
  return {
    ok: true,
    model: answer.model,
    route: { provider: answer.provider, moved: answer.moved },
  };
}

export const runsHere = (provider: WorkerAgentHarness): boolean =>
  daemonRunsHarness(provider);
