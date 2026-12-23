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

/**
 * Consolidation reads up to a few hundred KB of memory and rewrites the whole
 * index, which takes far longer than the generic background-worker backstop
 * on reasoning models.
 */
export const LOCAL_MEMORY_HELPER_TIMEOUT_MS = 25 * 60_000;

export interface LocalMemoryStructuredHelperOptions<T> {
  /** Observed task already started by the caller; routing is recorded on it. */
  taskKey: string;
  signal?: AbortSignal;
  preserveModelSelection?: boolean;
  kind:
    | 'local-memory-consolidation'
    | 'local-memory-chat-profile'
    | 'skill-suggestion-scan';
  label: string;
  /** Working directory: the memory scope the helper reports on. */
  scopeDir: string;
  workspaceId?: string;
  /**
   * Owner the background work is bound to. When present it replaces the
   * owner resolved from `workspaceId` and navigation, for both the policy
   * check and the invocation. Omit it to keep that resolution.
   */
  workOwner?: WorkOwner | null;
  /**
   * Whether local memory is on for this run. Defaults to `true`; a caller
   * that runs with local memory off passes `false` so the runner does not
   * claim it is on.
   */
  localMemoryEnabled?: boolean;
  helperModel: LocalMemoryHelperModel;
  systemPrompt: string;
  userMessage: string;
  schema: Record<string, unknown>;
  /** Claude terminal workers validate against this instead of `schema`. */
  resultValidationSchema?: Record<string, unknown>;
  onResultRejected?: (payload: unknown) => void;
  isResult: (value: unknown) => value is T;
  /** Defaults to {@link LOCAL_MEMORY_HELPER_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * Turns the helper may take; defaults to 10. A Claude helper retries a
   * rejected answer in the same session, so each turn re-sends the prompt.
   * Consolidation budgets its input for its own cap (CAN-10328).
   */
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

function timeoutError(timeoutMs: number, cause: unknown): Error {
  const message = `Local memory helper timed out after ${Math.round(timeoutMs / 60_000)} minutes.`;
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

/**
 * Runs one report-only structured helper for local memory on the user's
 * local memory model: no tools, no plugins, only the structured result.
 * The structured helper host refuses a model the stored organization policy
 * blocks, resolves its route, checks a bot scope's route is on-device, and
 * runs it on the local worker. The caller owns the observed task's start and
 * finalization.
 */
export async function runLocalMemoryStructuredHelper<T>(
  options: LocalMemoryStructuredHelperOptions<T>,
): Promise<StructuredHelperQueryResult<T>> {
  const { model, thinkingLevel, modelConfig } = options.helperModel;
  const onDeviceOnly = isBotMemoryScopeDir(options.scopeDir);
  const timeoutMs = options.timeoutMs ?? LOCAL_MEMORY_HELPER_TIMEOUT_MS;
  // The host aborts this controller at the deadline and when the worker
  // run is cancelled; a cancel on `options.signal` aborts it too.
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
      // `undefined` (including a spread one) keeps the workspace owner;
      // `null` is an explicit override.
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
      timeoutMs,
      localMemoryEnabled: options.localMemoryEnabled ?? true,
      routing: {
        onDeviceOnly,
        allowNoNativeAuthFallback: false,
        ...(options.preserveModelSelection !== undefined
          ? { preserveModelSelection: options.preserveModelSelection }
          : {}),
        // Memory runs only on the model chosen for it (see
        // `resolveLocalMemoryRunModel`); a skill scan may use the user's
        // gateway.
        ...(options.kind === 'skill-suggestion-scan'
          ? {}
          : { personalGatewaySwap: false }),
      },
      policyRefusalMessage: LOCAL_MEMORY_MODEL_BLOCKED_MESSAGE,
      auditTaskKey: options.taskKey,
      ...(options.signal ? { signal: options.signal } : {}),
      abortController,
      // The helper process starts in the scope folder, and a spawn into a
      // missing working directory fails as ENOENT. A user who has never
      // saved a memory has no user scope folder yet.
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
    if (abortController.signal.aborted) throw timeoutError(timeoutMs, error);
    throw error;
  }
}
