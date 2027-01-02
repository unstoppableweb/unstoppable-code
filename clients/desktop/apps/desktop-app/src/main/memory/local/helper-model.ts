import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  getExecutionHarnessForModel,
  getProviderForModel,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type ChatModel,
  type ModelHarness,
  type PreferencesData,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import {
  LOCAL_MEMORY_MODEL_BLOCKED_MESSAGE,
  LOCAL_MEMORY_MODEL_UNAVAILABLE_MESSAGE,
} from '@canopy/desktop-shared/types/local-memory';
import { resolveAvailableModel } from '../../lib/model-availability';
import type { ConsolidationRunOutcome } from './consolidation-state';

export interface LocalMemoryHelperModel {
  model: ChatModel;
  thinkingLevel: ThinkingLevel;
  modelConfig?: AgentModelConfig;
}

export class LocalMemoryModelUnavailableError extends Error {
  constructor() {
    super(LOCAL_MEMORY_MODEL_UNAVAILABLE_MESSAGE);
    this.name = 'LocalMemoryModelUnavailableError';
  }
}

export function resolveLocalMemoryHelperModel(
  preferences: Pick<
    PreferencesData,
    | 'localMemoryModel'
    | 'localMemoryThinkingLevel'
    | 'providerModelConfigDefaults'
  >,
): LocalMemoryHelperModel {
  const model = resolveAvailableModel(preferences.localMemoryModel);
  if (model === null) throw new LocalMemoryModelUnavailableError();
  return helperModelForChatModel(
    model,
    preferences.localMemoryThinkingLevel,
    preferences,
  );
}

function helperExecutionHarness(model: ChatModel): ModelHarness {
  const modelProvider = getProviderForModel(model);
  const executionHarness =
    getExecutionHarnessForModel(model) ??
    (modelProvider === 'codex'
      ? 'codex'
      : modelProvider
        ? 'claude'
        : undefined);
  if (!executionHarness) {
    throw new Error(`No execution harness is available for model "${model}".`);
  }
  return executionHarness;
}

export function helperModelForChatModel(
  model: ChatModel,
  thinkingLevel: ThinkingLevel,
  preferences: Pick<PreferencesData, 'providerModelConfigDefaults'>,
): LocalMemoryHelperModel {
  const modelConfig = resolveProviderModelConfig(
    helperExecutionHarness(model),
    { thinkingLevel },
    preferences.providerModelConfigDefaults,
  );
  return {
    model,
    thinkingLevel: modelConfig.thinkingLevel,
    modelConfig,
  };
}

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function resolveLocalMemoryRunModel(
  preferences: Parameters<typeof resolveLocalMemoryHelperModel>[0],
  workspaceId?: string,
  owner?: { workOwner: WorkOwner | null },
): Promise<
  { helperModel: LocalMemoryHelperModel } | { refusal: ConsolidationRunOutcome }
> {
  let helperModel: LocalMemoryHelperModel;
  try {
    helperModel = resolveLocalMemoryHelperModel(preferences);
    if (helperExecutionHarness(helperModel.model) === 'codex') {
      const { isCodexExecutableInstalled } =
        await import('../../codex/codex-executable-availability');
      if (!(await isCodexExecutableInstalled()))
        throw new LocalMemoryModelUnavailableError();
    }
  } catch (error) {
    return {
      refusal:
        error instanceof LocalMemoryModelUnavailableError
          ? { result: 'skipped', reason: error.message }
          : { result: 'failed', reason: failureReason(error) },
    };
  }
  try {
    const { isLocalMemoryModelBlockedByPolicy } =
      await import('./model-policy');
    if (
      await isLocalMemoryModelBlockedByPolicy(
        helperModel.model,
        workspaceId,
        owner,
      )
    ) {
      return {
        refusal: {
          result: 'skipped',
          reason: LOCAL_MEMORY_MODEL_BLOCKED_MESSAGE,
        },
      };
    }
  } catch (error) {
    return { refusal: { result: 'failed', reason: failureReason(error) } };
  }
  const provider = getProviderForModel(helperModel.model);
  if (provider === 'claude' || provider === 'codex') {
    const [
      { isNoBillingSourceRefusalCached },
      { helperNoBillingSourceMessage },
    ] = await Promise.all([
      import('../../agents/no-billing-source-refusal'),
      import('@canopy/desktop-shared/node/agent/helper-no-billing-source'),
    ]);
    if (
      isNoBillingSourceRefusalCached(
        {
          model: helperModel.model,
          ...(workspaceId === undefined ? {} : { projectId: workspaceId }),
        },
        provider,
      )
    ) {
      return {
        refusal: {
          result: 'skipped',
          reason: helperNoBillingSourceMessage(provider),
        },
      };
    }
  }
  return { helperModel };
}
