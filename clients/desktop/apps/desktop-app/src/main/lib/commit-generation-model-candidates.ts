import {
  getProviderForModel,
  isOllamaModel,
  resolveKnownModel,
  type AgentProviderType,
  type AiCreditsRoutingMode,
  type ChatModel,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import { CREDITS_LANE_DEFAULT_CANDIDATES } from '@canopy/desktop-shared/lib/default-model-lane';
import { isGatewayRoutableModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import { isProviderQuotaReached } from '../agents/ai-credits-quota-state';
import {
  isModelBlockedByStoredPolicy,
  isStoredModelPolicyReadDegraded,
} from './model-policy-state';
import { logMainProcessWarn } from './main-process-logging';
import { resolveHelperWorkOwner } from '../ollama/helper-invocation';

export const MAX_COMMIT_GENERATION_MODEL_CANDIDATES = 4;

export interface CommitGenerationModelPlan {
  model: ChatModel;
  fallbackModels: ChatModel[];
  aiCreditsRoutingMode?: AiCreditsRoutingMode;
}

export interface ResolveCommitGenerationModelCandidatesInput {
  preferences: PreferencesData;
  primaryModel: ChatModel;
  workspaceId?: string;
}

function worktreeDefaultModel(
  preferences: PreferencesData,
  provider: AgentProviderType,
): ChatModel | undefined {
  return preferences.defaultWorktreeModelByProvider[provider]?.model;
}

function creditsLaneConsented(preferences: PreferencesData): boolean {
  if (preferences.aiCreditsRoutingMode === 'on') {
    return true;
  }
  return (
    preferences.aiCreditsRoutingMode === 'on-quota' &&
    (isProviderQuotaReached('claude') || isProviderQuotaReached('codex'))
  );
}

function collectCandidates(
  input: ResolveCommitGenerationModelCandidatesInput,
): ChatModel[] {
  const { preferences, primaryModel } = input;
  const selected = preferences.defaultWorktreeProvider;
  const otherNative: AgentProviderType[] =
    selected === 'claude'
      ? ['codex']
      : selected === 'codex'
        ? ['claude']
        : ['claude', 'codex'];

  const selectedRunsHelpers =
    selected === 'claude' || selected === 'codex' || selected === 'ollama';

  const candidates: (ChatModel | undefined)[] = [
    primaryModel,
    selectedRunsHelpers
      ? worktreeDefaultModel(preferences, selected)
      : undefined,
    ...otherNative.map((provider) =>
      worktreeDefaultModel(preferences, provider),
    ),
    ...(creditsLaneConsented(preferences)
      ? CREDITS_LANE_DEFAULT_CANDIDATES
      : []),
  ];
  return candidates.filter(
    (model): model is ChatModel => typeof model === 'string' && model !== '',
  );
}

export function isDemotedForQuota(
  model: ChatModel,
  aiCreditsRoutingMode: AiCreditsRoutingMode | undefined,
): boolean {
  const provider = getProviderForModel(model);
  if (provider !== 'claude' && provider !== 'codex') {
    return false;
  }
  if (!isProviderQuotaReached(provider)) {
    return false;
  }
  const gatewayCarries =
    aiCreditsRoutingMode === 'on' || aiCreditsRoutingMode === 'on-quota';
  return !(gatewayCarries && isGatewayRoutableModel(model));
}

export async function resolveCommitGenerationModelCandidates(
  input: ResolveCommitGenerationModelCandidatesInput,
): Promise<CommitGenerationModelPlan> {
  const aiCreditsRoutingMode = input.preferences.aiCreditsRoutingMode;
  try {
    return { ...(await resolveCandidates(input)), aiCreditsRoutingMode };
  } catch (error) {
    logMainProcessWarn(
      `[commit-message] Could not resolve fallback commit models: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return {
      model: input.primaryModel,
      fallbackModels: [],
      aiCreditsRoutingMode,
    };
  }
}

async function resolveCandidates(
  input: ResolveCommitGenerationModelCandidatesInput,
): Promise<CommitGenerationModelPlan> {
  const configuredPrimary: ChatModel = input.primaryModel;
  if (isOllamaModel(input.primaryModel)) {
    return { model: input.primaryModel, fallbackModels: [] };
  }

  const known: ChatModel[] = [];
  const seen = new Set<ChatModel>();
  for (const model of collectCandidates(input)) {
    const canonical = resolveKnownModel(model);
    if (canonical !== undefined && !seen.has(canonical)) {
      seen.add(canonical);
      known.push(model);
    }
  }
  if (!known.includes(configuredPrimary)) {
    logMainProcessWarn(
      `[commit-message] Configured commit model ${configuredPrimary} is not a known model; using fallback candidates.`,
    );
  }

  let allowed = known;
  if (!isStoredModelPolicyReadDegraded()) {
    const workOwner = await resolveHelperWorkOwner({
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    }).catch(() => undefined);
    const blocked = await Promise.all(
      known.map((model) =>
        model === input.primaryModel
          ? Promise.resolve(false)
          : isModelBlockedByStoredPolicy(model, workOwner),
      ),
    );
    allowed = known.filter((_model, index) => !blocked[index]);
  }

  const routingMode = input.preferences.aiCreditsRoutingMode;
  const preferred = allowed.filter(
    (model) => !isDemotedForQuota(model, routingMode),
  );
  const demoted = allowed.filter((model) =>
    isDemotedForQuota(model, routingMode),
  );
  const ranked = [...preferred, ...demoted];
  const ordered = ranked.slice(0, MAX_COMMIT_GENERATION_MODEL_CANDIDATES);
  if (
    ranked.indexOf(configuredPrimary) >= MAX_COMMIT_GENERATION_MODEL_CANDIDATES
  ) {
    logMainProcessWarn(
      `[commit-message] Configured commit model ${configuredPrimary} was quota-demoted past the candidate cap and will not be attempted.`,
    );
  }

  const [model, ...fallbackModels] = ordered;
  if (model === undefined) {
    return { model: input.primaryModel, fallbackModels: [] };
  }
  return { model, fallbackModels };
}
