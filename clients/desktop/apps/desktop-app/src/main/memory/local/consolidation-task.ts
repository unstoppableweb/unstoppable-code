import type {
  AgentModelConfig,
  ChatModel,
  ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { getStructuredHelperQueryErrorUsage } from '@canopy/desktop-shared/lib/structured-helper-query';
import type {
  ConsolidationInput,
  ConsolidationOutput,
} from '@canopy/memory-consolidation/input';
import type {
  MemoryConsolidationModelRequest,
  MemoryConsolidationResult,
} from '@canopy/memory-consolidation/run';
import { isHelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import {
  finalizeObservedHelperTask,
  startObservedHelperTask,
} from '../../lib/helper-observed-task';
import { CONSOLIDATION_MAX_MODEL_TURNS } from '@canopy/memory-consolidation/model-budget';
import { runLocalMemoryStructuredHelper } from './structured-helper';

/*
 * CAN-9910 O6: consolidation runs on core-daemon only. Main keeps the one
 * structured helper call the daemon asks its owner to run.
 */

export interface RunConsolidationOptions {
  scopeDir: string;
  workspaceId?: string;
  model: ChatModel;
  thinkingLevel: ThinkingLevel;
  modelConfig?: AgentModelConfig;
  shouldContinue?: () => boolean | Promise<boolean>;
  /**
   * Snapshot MEMORY.md and the topics before the write (default). A rebuild
   * turns this off for its own runs; its one snapshot precedes all of them.
   */
  snapshotBeforeWrite?: boolean;
  generate?: (
    input: ConsolidationInput,
    options: RunConsolidationOptions,
  ) => Promise<ConsolidationOutput | null>;
  /** Test seam for the one compaction retry of an oversized index. */
  compact?: (
    prompt: string,
    options: RunConsolidationOptions,
  ) => Promise<unknown>;
  now?: Date;
  /** Why a synced replica's run takes its lease (design §11.2). */
  leaseReason?: 'scheduled' | 'manual';
}

export type RunConsolidationResult =
  | MemoryConsolidationResult
  | (Omit<MemoryConsolidationResult, 'status'> & { status: 'skipped' });

const OBSERVED_TASK_LABELS: Record<
  MemoryConsolidationModelRequest['purpose'],
  string
> = {
  consolidation: 'Memory Consolidation',
  compaction: 'Memory Compaction',
};

/**
 * One structured call on the user's local memory model, observed as a
 * helper task. A failed call records its failure here; otherwise the shared
 * run settles the task once it knows whether the answer was used.
 */
export async function generateStructuredOutput<T = unknown>(
  request: {
    purpose: MemoryConsolidationModelRequest['purpose'];
    systemPrompt: string;
    userMessage: string;
    schema: Record<string, unknown>;
    resultValidationSchema?: Record<string, unknown>;
    isResult: (value: unknown) => value is T;
    onResultRejected?: (payload: unknown) => void;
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
      onResultRejected: request.onResultRejected,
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
      // Refused before any spawn: the provider is signed out with no billing
      // source (CAN-7062). The run fails without consuming its input; the
      // run-model check skips later runs before they open an entry.
      isHelperNoBillingSourceError(error) ? 'cancelled' : 'failure',
      error instanceof Error ? error.message : String(error),
      // Unwraps TransientAgentRetryExhaustedError too, so exhausted retries
      // still record their accumulated cross-attempt usage.
      getStructuredHelperQueryErrorUsage(error),
    );
    throw error;
  }
}
