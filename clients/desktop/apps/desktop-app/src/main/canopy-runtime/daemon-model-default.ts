import type {
  WorkerAgentHostActionRequest,
  WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type {
  AgentProviderType,
  ChatModel,
  PreferencesData,
  ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import type { LaneCredentialScope } from '../lib/default-model-lane-resolver';

/*
 * Electron main's answer to `owner.model.default` (CAN-6995 G2-b): the model
 * a daemon chat turn that names none runs on. Main resolves it exactly as its
 * own model-less send does (worktree-chat-turn.ts, `laneDefault`): the
 * preferences file, the chat or worktree lane by the workspace, the same
 * workspace credential scope, the turn's provider forced, and no Portal
 * projection stamp. AI Credits, gateway and account routing stay here. A lane
 * that hands back another provider's model is answered with that provider
 * (`resolveLaneSubstitutedProviderType`), so the daemon runs nothing it was
 * not told about. No preferences, or no dispatchable default
 * (`NoDispatchableModelError`), is answered `selection: null`.
 */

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
    scope: 'chat' | 'worktree',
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
  };
}

const NONE: ModelDefaultResult = { status: 'model.default', selection: null };

export async function answerDaemonModelDefault(
  request: ModelDefaultRequest,
  deps?: DaemonModelDefaultDeps,
): Promise<ModelDefaultResult> {
  const d = deps ?? (await loadDeps());
  const preferences = await d.readPreferences().catch(() => null);
  if (!preferences) return NONE;
  let model: ChatModel;
  try {
    ({ model } = await d.requireLaneAwareDefaultSelection(
      preferences,
      d.isCoworkWorkspace(request.workspaceId) ? 'chat' : 'worktree',
      // Same workspace the turn's environment resolves for.
      { workspaceId: request.workspaceId },
      request.provider,
      // Forced to this turn's provider: "what should THIS turn run?", so it
      // must not stamp the Portal catalog projection.
      false,
    ));
  } catch (error) {
    if (d.isNoDispatchableModel(error)) return NONE;
    throw error;
  }
  const substituted = d.laneSubstitutedProvider({
    explicitModel: undefined,
    requestedProviderType: request.provider,
    selectedModel: model,
  });
  const provider = substituted ?? request.provider;
  // The daemon runs Claude and Codex turns only; any other lane has none.
  if (provider !== 'claude' && provider !== 'codex') return NONE;
  return { status: 'model.default', selection: { model, provider } };
}
