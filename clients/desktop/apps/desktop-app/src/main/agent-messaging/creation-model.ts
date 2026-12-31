import { AgentModelSelectionError } from '@canopy/execution-engine/lib/agent-model-selection';
import {
  getAgentModelSelectionId,
  getExecutionHarnessForModel,
  isAgentModel,
  isInheritingAgentModel,
  resolveKnownModel,
  resolveModelAlias,
  type AgentProviderType,
  type ChatCommand,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import type {
  AgentExecutionHarness,
  ModelCatalog,
} from '@canopy/protocol/models';
import { supportsChatHarnessChoice } from '@canopy/desktop-shared/lib/chat-model-selection';
import { AgentChatSendError } from './send-orchestration';
import { freshPinAwaitsAssignments } from '../models/fresh-pin-harness';
import { pinInheritingAgentToDestination } from '../agents/agent-default-model';
import {
  resolveAgentModelRuntime,
  type ResolvedAgentModelRuntime,
} from '../agents/agent-model-runtime';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import {
  checkChatModelAdmission,
  checkChatModelConnection,
} from '../agents/chat-model-eligibility';

export interface CreationModelSelection {
  model: ChatModel;
  agentId?: string;
  executionHarness?: AgentExecutionHarness;
  fromDestinationDefault: boolean;
}

type CreateTabSeed = Omit<
  Extract<ChatCommand, { type: 'chat.create_tab' }>,
  'type' | 'tabId'
>;

export async function resolveCreationModelSelection(
  requested: string,
  target: { projectId: string; taskId: string },
  options: {
    executionHarness?: AgentExecutionHarness;
    approvalCompatibleDefault?: boolean;
    keepSavedLocalDefault?: boolean;
    workOwner?: WorkOwner;
  } = {},
): Promise<CreationModelSelection> {
  const known = resolveKnownModel(requested);
  if (!known)
    throw new AgentChatSendError(
      'not_found',
      `Model ${requested} is not available. Use models.list to choose a model.`,
    );
  if (
    options.executionHarness !== undefined &&
    !supportsChatHarnessChoice(known, options.executionHarness)
  )
    throw new AgentChatSendError(
      'validation_failed',
      `Model ${requested} does not run on the ${options.executionHarness} harness. Use its harnessChoices from models.list, or omit executionHarness.`,
    );
  const executionHarness =
    !freshPinAwaitsAssignments(known) &&
    options.executionHarness === getExecutionHarnessForModel(known)
      ? undefined
      : options.executionHarness;
  let model: ChatModel;
  try {
    model = await pinInheritingAgentToDestination(
      known,
      target.projectId,
      options,
    );
  } catch (error) {
    throw error instanceof AgentModelSelectionError &&
      error.code === 'destination_default_unavailable'
      ? new AgentChatSendError(
          'target_not_ready',
          'The target project has no default model for this Agent.',
        )
      : new AgentChatSendError(
          'validation_failed',
          error instanceof Error ? error.message : 'The model is invalid.',
        );
  }
  let runtime: ResolvedAgentModelRuntime;
  try {
    runtime = await resolveAgentModelRuntime({
      model,
      projectId: target.projectId,
    });
  } catch (error) {
    if (error instanceof AgentModelSelectionError)
      throw new AgentChatSendError('validation_failed', error.message);
    throw new AgentChatSendError(
      'not_found',
      isAgentModel(model)
        ? 'The selected Agent is not available in the target project.'
        : `Model ${requested} is not available. Use models.list to choose a model.`,
    );
  }
  try {
    await assertRunnableForTargetOwner(
      model,
      executionHarness === undefined
        ? runtime
        : { ...runtime, executionHarness },
      target,
      options.workOwner,
    );
  } catch (error) {
    if (error instanceof AgentChatSendError) throw error;
    throw new AgentChatSendError(
      'target_not_ready',
      'The model could not be checked for the target project. Nothing was created; retry later.',
    );
  }
  return {
    model,
    fromDestinationDefault: isInheritingAgentModel(known),
    ...(isAgentModel(model)
      ? { agentId: getAgentModelSelectionId(model) }
      : {}),
    ...(executionHarness === undefined ? {} : { executionHarness }),
  };
}

async function assertRunnableForTargetOwner(
  model: ChatModel,
  { providerType, executionHarness, runtimeModel }: ResolvedAgentModelRuntime,
  target: { projectId: string; taskId: string },
  runOwner: WorkOwner | undefined,
): Promise<void> {
  const connection = await checkChatModelConnection({
    providerType,
    executionHarness,
  });
  if (!connection.ok)
    throw new AgentChatSendError(
      'target_not_ready',
      connection.message ??
        `${connection.label} is not connected in the desktop app.`,
    );
  const workOwner =
    runOwner ??
    (await resolveAiCreditsScopeOwner({
      kind: 'work',
      projectId: target.projectId,
      worktreeId: target.taskId,
    }));
  if (!workOwner)
    throw new AgentChatSendError(
      'target_not_ready',
      'The owner of the target project could not be read. Nothing was created; retry later.',
    );
  const admission = await checkChatModelAdmission({
    model,
    policyModel: runtimeModel,
    workOwner,
  });
  if (!admission.ok)
    throw new AgentChatSendError('validation_failed', admission.message);
}

export async function resolveCreationModelSeed(
  projectId: string,
  model: ChatModel,
  fromDestinationDefault = false,
  providerType?: AgentProviderType,
  options?: { approvalCompatibleDefault?: boolean; workOwner?: WorkOwner },
): Promise<CreateTabSeed | { noDispatchableModel: string }> {
  const { resolveRemoteCreateTabSeed } =
    await import('../remote-control/host/remote-chat-create');
  const route = parseAgentRouteModelId(model);
  if (route && fromDestinationDefault && !providerType) {
    const defaults = await resolveRemoteCreateTabSeed(
      projectId,
      undefined,
      options,
    );
    if (
      !('noDispatchableModel' in defaults) &&
      defaults.model !== undefined &&
      resolveModelAlias(defaults.model) === resolveModelAlias(route.baseModel)
    ) {
      const { defaultStampModel, ...seed } = defaults;
      void defaultStampModel;
      return { ...seed, model };
    }
  }
  return resolveRemoteCreateTabSeed(projectId, {
    model,
    ...(providerType === undefined ? {} : { providerType }),
  });
}

export async function assertCreationThinkingLevel(
  thinkingLevel: ThinkingLevel,
  requestedModel: string | undefined,
  target: { projectId: string; taskId: string },
  seed: CreateTabSeed,
  executionHarness?: AgentExecutionHarness,
): Promise<void> {
  if (thinkingLevel === 'persistent') {
    const { preparePersistentSettings, PersistentSettingsRefusal } =
      await import('../model-routing/codex-persistent-settings');
    try {
      await preparePersistentSettings(
        { projectId: target.projectId, worktreeId: target.taskId },
        undefined,
        { ...seed, executionHarness },
      );
    } catch (error) {
      if (error instanceof PersistentSettingsRefusal)
        throw new AgentChatSendError('validation_failed', error.message);
      throw error;
    }
    return;
  }
  const [{ buildProjectedModelCatalog }, { resolveCatalogAgentDefaultModel }] =
    await Promise.all([
      import('../remote-projection/model-catalog-projection'),
      import('../agents/agent-default-model'),
    ]);
  const owner = await resolveAiCreditsScopeOwner({
    kind: 'work',
    projectId: target.projectId,
    worktreeId: target.taskId,
  });
  const entry = buildProjectedModelCatalog(undefined, {
    cursor: true,
    antigravity: true,
    copilot: true,
    opencode: true,
    owner,
    agentDefaultModel: await resolveCatalogAgentDefaultModel(target.projectId),
  }).find((option) =>
    requestedModel === undefined
      ? option.isDefault
      : option.id === requestedModel ||
        option.id === resolveKnownModel(requestedModel),
  );
  if (!entry)
    throw new AgentChatSendError(
      'not_found',
      requestedModel === undefined
        ? 'There is no default model to apply thinkingLevel to. Choose a model from models.list.'
        : `Model ${requestedModel} is not available. Use models.list to choose a model.`,
    );
  const levels = entry.supportedThinkingLevels ?? entry.thinkingLevels;
  if (levels && !levels.includes(thinkingLevel))
    throw new AgentChatSendError(
      'validation_failed',
      levels.length === 0
        ? `Model ${entry.id} does not support thinking levels.`
        : `Model ${entry.id} does not support thinking level ${thinkingLevel}. Supported levels: ${levels.join(', ')}.`,
    );
}

export async function projectPersistentCreationChoices(
  models: ModelCatalog,
  scope: { projectId: string; worktreeId: string },
): Promise<void> {
  const nativeModels = models.filter(
    (option) =>
      option.available &&
      option.provider === 'codex' &&
      option.kind !== 'agent',
  );
  if (!nativeModels.length) return;
  const { readCodexSpeedCatalog } =
    await import('../model-routing/codex-account-models');
  const { preparePersistentSettings, PersistentSettingsRefusal } =
    await import('../model-routing/codex-persistent-settings');
  const catalog = await readCodexSpeedCatalog();
  const candidates = new Set(
    catalog.models
      .filter(
        (row) => !row.hidden && row.reasoningEfforts?.includes('persistent'),
      )
      .map((row) => row.model),
  );
  for (const option of nativeModels) {
    if (!candidates.has(option.id)) continue;
    const model = resolveKnownModel(option.id);
    if (model !== option.id) continue;
    const seed = await resolveCreationModelSeed(scope.projectId, model);
    if ('noDispatchableModel' in seed) continue;
    try {
      await preparePersistentSettings(scope, undefined, seed);
      option.codexPersistentAvailable = true;
    } catch (error) {
      if (!(error instanceof PersistentSettingsRefusal)) throw error;
    }
  }
}
