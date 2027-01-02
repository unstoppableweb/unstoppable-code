import type {
  AgentModelConfig,
  ChatModel,
  ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { getStructuredHelperQueryErrorUsage } from '@canopy/desktop-shared/lib/structured-helper-query';
import type { MemoryConsolidationModelRequest } from '@canopy/memory-consolidation/run';
import { isHelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import {
  finalizeObservedHelperTask,
  startObservedHelperTask,
} from '../../lib/helper-observed-task';
import { CONSOLIDATION_MAX_MODEL_TURNS } from '@canopy/memory-consolidation/model-budget';
import { runLocalMemoryStructuredHelper } from './structured-helper';

export interface RunConsolidationOptions {
  scopeDir: string;
  workspaceId?: string;
  model: ChatModel;
  thinkingLevel: ThinkingLevel;
  modelConfig?: AgentModelConfig;
}

const OBSERVED_TASK_LABELS: Record<
  MemoryConsolidationModelRequest['purpose'],
  string
> = {
  consolidation: 'Memory Consolidation',
  compaction: 'Memory Compaction',
};

export async function generateStructuredOutput<T = unknown>(
  request: {
    purpose: MemoryConsolidationModelRequest['purpose'];
    systemPrompt: string;
    userMessage: string;
    schema: Record<string, unknown>;
    resultValidationSchema?: Record<string, unknown>;
    isResult: (value: unknown) => value is T;
  },
  options: RunConsolidationOptions & { signal?: AbortSignal },
): Promise<{
  value: T | null;
  settle?: (outcome: 'success' | 'failure', reason?: string) => void;
}> {
  const model = options.model;
  const taskKey = `helper:local-memory-consolidation:${options.scopeDir}:${Date.now()}`;
  startObservedHelperTask({
    taskKey,
    eventType: 'local_memory_consolidation',
    label: OBSERVED_TASK_LABELS[request.purpose],
    model,
    modelConfig: options.modelConfig,
  });
  try {
    const result = await runLocalMemoryStructuredHelper({
      taskKey,
      ...(options.signal ? { signal: options.signal } : {}),
      kind: 'local-memory-consolidation',
      label: 'Local Memory Consolidation',
      scopeDir: options.scopeDir,
      workspaceId: options.workspaceId,
      helperModel: {
        model,
        thinkingLevel: options.thinkingLevel,
        modelConfig: options.modelConfig,
      },
      systemPrompt: request.systemPrompt,
      userMessage: request.userMessage,
      schema: request.schema,
      resultValidationSchema: request.resultValidationSchema,
      isResult: request.isResult,
      maxTurns: CONSOLIDATION_MAX_MODEL_TURNS,
    });
    const usage = result.usage;
    return {
      value: result.value,
      settle: (outcome, reason): void => {
        finalizeObservedHelperTask(taskKey, outcome, reason, usage);
      },
    };
  } catch (error) {
    finalizeObservedHelperTask(
      taskKey,
      isHelperNoBillingSourceError(error) ? 'cancelled' : 'failure',
      error instanceof Error ? error.message : String(error),
      getStructuredHelperQueryErrorUsage(error),
    );
    throw error;
  }
}
