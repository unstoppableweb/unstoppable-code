import {
  modelDefaultsScope,
  type ModelDefaultsScope,
} from '@canopy/core-runtime/node/preferences/domain';
import {
  WORKER_AGENT_HARNESSES,
  type WorkerAgentHarness,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import {
  getProviderForModel,
  type AgentProviderType,
  type ChatModel,
  type PreferencesData,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import type { LaneCredentialScope } from '../lib/default-model-lane-resolver';

type ModelDefaultRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'owner.model.default' }
>;
type ModelDefaultResult = Extract<
  WorkerAgentHostResult,
  { status: 'model.default' }
>;

export interface DaemonModelDefaultDeps {
  readonly readPreferences: () => Promise<PreferencesData>;
  readonly isCoworkWorkspace: (workspaceId: string) => boolean;
  readonly requireLaneAwareDefaultSelection: (
    preferences: PreferencesData,
    scope: ModelDefaultsScope,
    credentialScope: LaneCredentialScope,
    preferredProvider?: AgentProviderType,
    stampProjection?: boolean,
  ) => Promise<ProviderModelSelection>;
  readonly isNoDispatchableModel: (error: unknown) => boolean;
  readonly laneSubstitutedProvider: (input: {
    explicitModel: ChatModel | undefined;
    requestedProviderType: AgentProviderType | undefined;
    selectedModel: ChatModel | undefined;
  }) => AgentProviderType | undefined;
  readonly providerForModel: (
    model: ChatModel,
  ) => AgentProviderType | undefined;
}

async function loadDeps(): Promise<DaemonModelDefaultDeps> {
  const [resolver, preferences, registry, substitution] = await Promise.all([
    import('../lib/default-model-lane-resolver'),
    import('../lib/preferences-store'),
    import('../lib/workspace-registry'),
    import('../lib/lane-substituted-provider'),
  ]);
  return {
    readPreferences: preferences.readPreferencesFile,
    isCoworkWorkspace: registry.isCoworkWorkspace,
    requireLaneAwareDefaultSelection: resolver.requireLaneAwareDefaultSelection,
    isNoDispatchableModel: (error) =>
      error instanceof resolver.NoDispatchableModelError,
    laneSubstitutedProvider: substitution.resolveLaneSubstitutedProviderType,
    providerForModel: getProviderForModel,
  };
}

const isWorkerHarness = (
  provider: AgentProviderType | undefined,
): provider is WorkerAgentHarness =>
  WORKER_AGENT_HARNESSES.some((known) => known === provider);

const NONE: ModelDefaultResult = { status: 'model.default', selection: null };

export async function answerDaemonModelDefault(
  request: ModelDefaultRequest,
  deps?: DaemonModelDefaultDeps,
): Promise<ModelDefaultResult> {
  const d = deps ?? (await loadDeps());
  const anyProvider = request.anyProvider === true;
  const requested = request.provider;
  const preferences = await d.readPreferences().catch(() => null);
  if (!preferences) return NONE;
  let model: ChatModel;
  try {
    ({ model } = await d.requireLaneAwareDefaultSelection(
      preferences,
      modelDefaultsScope({
        coworkProject: d.isCoworkWorkspace(request.workspaceId),
      }),
      { workspaceId: request.workspaceId },
      requested,
      false,
    ));
  } catch (error) {
    if (d.isNoDispatchableModel(error)) return NONE;
    throw error;
  }
  const substituted = d.laneSubstitutedProvider({
    explicitModel: undefined,
    requestedProviderType: requested,
    selectedModel: model,
  });
  const provider = substituted ?? requested ?? d.providerForModel(model);
  if (anyProvider) {
    if (!isWorkerHarness(provider)) return NONE;
    return { status: 'model.default', selection: { model, provider } };
  }
  if (provider !== 'claude' && provider !== 'codex') return NONE;
  return { status: 'model.default', selection: { model, provider } };
}
