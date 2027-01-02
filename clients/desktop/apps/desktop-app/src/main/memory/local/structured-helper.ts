import { HELPER_ON_DEVICE_UNAVAILABLE_REASON } from '@canopy/core-runtime/node/agent/helpers';
import type { WorkerAgentHelperKind } from '@canopy/protocol/canopy-core';
import {
  assertOnDeviceHelperModel,
  runStructuredHelperThroughWorker,
} from '../../helper-runs/helper-runs';
import { LOCAL_MEMORY_MODEL_BLOCKED_MESSAGE } from '@canopy/desktop-shared/types/local-memory';
import { isOllamaModel } from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  getStructuredHelperQueryErrorUsage,
  StructuredHelperQueryError,
  type StructuredHelperQueryResult,
} from '@canopy/desktop-shared/lib/structured-helper-query';
import type { LocalMemoryHelperModel } from './helper-model';
import { isBotMemoryScopeDir } from '../../lib/paths';
import {
  assertBotMemoryScopePathContained,
  ensureOwnerOnlyDir,
} from '@canopy/memory-store/memory-files';

export const BOT_MEMORY_MODEL_UNAVAILABLE_REASON =
  HELPER_ON_DEVICE_UNAVAILABLE_REASON;

export const LOCAL_MEMORY_HELPER_TIMEOUT_MS = 25 * 60_000;

export interface LocalMemoryStructuredHelperOptions<T> {
  taskKey: string;
  signal?: AbortSignal;
  preserveModelSelection?: boolean;
  kind:
    | 'local-memory-consolidation'
    | 'local-memory-chat-profile'
    | 'skill-suggestion-scan';
  label: string;
  scopeDir: string;
  workspaceId?: string;
  workOwner?: WorkOwner | null;
  localMemoryEnabled?: boolean;
  helperModel: LocalMemoryHelperModel;
  systemPrompt: string;
  userMessage: string;
  schema: Record<string, unknown>;
  resultValidationSchema?: Record<string, unknown>;
  onResultRejected?: (payload: unknown) => void;
  isResult: (value: unknown) => value is T;
  maxTurns?: number;
}

const HELPER_KIND_BY_MEMORY_KIND = {
  'local-memory-consolidation': 'local_memory_consolidation',
  'local-memory-chat-profile': 'local_memory_chat_profile',
  'skill-suggestion-scan': 'skill_suggestion_scan',
} as const satisfies Record<
  LocalMemoryStructuredHelperOptions<unknown>['kind'],
  WorkerAgentHelperKind
>;

function timeoutError(cause: unknown): Error {
  const message = `Local memory helper timed out after ${Math.round(LOCAL_MEMORY_HELPER_TIMEOUT_MS / 60_000)} minutes.`;
  const usage = getStructuredHelperQueryErrorUsage(cause);
  return usage
    ? new StructuredHelperQueryError(message, usage)
    : new Error(message);
}

export async function assertOnDeviceBotMemoryModel(
  model: LocalMemoryHelperModel['model'],
): Promise<void> {
  if (!isOllamaModel(model)) {
    throw new Error(BOT_MEMORY_MODEL_UNAVAILABLE_REASON);
  }
  await assertOnDeviceHelperModel(
    model,
    AbortSignal.timeout(LOCAL_MEMORY_HELPER_TIMEOUT_MS),
  );
}

export async function runLocalMemoryStructuredHelper<T>(
  options: LocalMemoryStructuredHelperOptions<T>,
): Promise<StructuredHelperQueryResult<T>> {
  const { model, thinkingLevel, modelConfig } = options.helperModel;
  const onDeviceOnly = isBotMemoryScopeDir(options.scopeDir);
  const abortController = new AbortController();
  try {
    const outcome = await runStructuredHelperThroughWorker<T>({
      kind: HELPER_KIND_BY_MEMORY_KIND[options.kind],
      runnerKind: options.kind,
      label: options.label,
      model,
      thinkingLevel,
      ...(modelConfig !== undefined ? { modelConfig } : {}),
      ...(options.workspaceId !== undefined
        ? { workspaceId: options.workspaceId }
        : {}),
      ...(options.workOwner !== undefined
        ? { workOwner: options.workOwner }
        : {}),
      cwd: options.scopeDir,
      systemPrompt: options.systemPrompt,
      userMessage: options.userMessage,
      schema: options.schema,
      ...(options.resultValidationSchema
        ? { resultValidationSchema: options.resultValidationSchema }
        : {}),
      maxTurns: options.maxTurns ?? 10,
      timeoutMs: LOCAL_MEMORY_HELPER_TIMEOUT_MS,
      localMemoryEnabled: options.localMemoryEnabled ?? true,
      routing: {
        onDeviceOnly,
        allowNoNativeAuthFallback: false,
        ...(options.preserveModelSelection !== undefined
          ? { preserveModelSelection: options.preserveModelSelection }
          : {}),
        ...(options.kind === 'skill-suggestion-scan'
          ? {}
          : { personalGatewaySwap: false }),
      },
      policyRefusalMessage: LOCAL_MEMORY_MODEL_BLOCKED_MESSAGE,
      auditTaskKey: options.taskKey,
      ...(options.signal ? { signal: options.signal } : {}),
      abortController,
      prepareCwd: (): Promise<void> =>
        onDeviceOnly
          ? assertBotMemoryScopePathContained(options.scopeDir)
          : ensureOwnerOnlyDir(options.scopeDir, {
              trustedScopeRoot: options.scopeDir,
            }),
      ...(onDeviceOnly
        ? {
            guardCwd: (): Promise<void> =>
              assertBotMemoryScopePathContained(options.scopeDir),
          }
        : {}),
      isResult: options.isResult,
      ...(options.onResultRejected
        ? { onResultRejected: options.onResultRejected }
        : {}),
    });
    return { value: outcome.value, usage: outcome.usage };
  } catch (error) {
    if (options.signal?.aborted) {
      const usage = getStructuredHelperQueryErrorUsage(error);
      throw usage
        ? new StructuredHelperQueryError('Local memory helper cancelled', usage)
        : new Error('Local memory helper cancelled');
    }
    if (abortController.signal.aborted) throw timeoutError(error);
    throw error;
  }
}
