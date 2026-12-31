import { MEMORY_CONSTANTS, type LlmJson } from '@canopy/memory-engine';
import {
  fetchGatewayWithRetry,
  GatewayRequestCancelledError,
  type GatewayRequestPolicy,
  type RetryDependencies,
} from './gateway';
import { readGatewayCostUsdFromCompletion } from '@/lib/llm-proxy/cost-extractor';

interface CompletionResult {
  content: string;
  finishReason: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
}

type CompletionUsage = Omit<CompletionResult, 'content' | 'finishReason'>;

export class LlmResponseTruncatedError extends Error {
  override name = 'LlmResponseTruncatedError';
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  gatewayRequests: number;
}

export class LlmCompletionError extends Error {
  override name = 'LlmCompletionError';

  constructor(
    public readonly cause: unknown,
    public readonly usage: LlmUsage,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
  }
}

interface CompletionWaiter {
  resume: () => void;
}

const waiters: CompletionWaiter[] = [];
let activeCompletions = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function acquire(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new GatewayRequestCancelledError('AI Gateway request cancelled');
  }
  if (activeCompletions < MEMORY_CONSTANTS.LLM_MAX_CONCURRENCY) {
    activeCompletions += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const waiter: CompletionWaiter = {
      resume: () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      },
    };
    const cancel = (): void => {
      const index = waiters.indexOf(waiter);
      if (index === -1) return;
      waiters.splice(index, 1);
      signal?.removeEventListener('abort', cancel);
      reject(new GatewayRequestCancelledError('AI Gateway request cancelled'));
    };
    waiters.push(waiter);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

function release(): void {
  const next = waiters.shift();
  if (next !== undefined) {
    next.resume();
    return;
  }
  activeCompletions -= 1;
}

function matchesType(value: unknown, type: unknown): boolean {
  if (Array.isArray(type))
    return type.some((entry) => matchesType(value, entry));
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return isRecord(value);
  if (type === 'integer')
    return typeof value === 'number' && Number.isInteger(value);
  return typeof value === type;
}

function validates(value: unknown, schema: unknown): boolean {
  if (!isRecord(schema)) return true;
  if ('type' in schema && !matchesType(value, schema['type'])) return false;
  if (Array.isArray(schema['enum']) && !schema['enum'].includes(value))
    return false;
  if (Array.isArray(value) && 'items' in schema) {
    return value.every((item) => validates(item, schema['items']));
  }
  if (!isRecord(value)) return true;
  const properties = isRecord(schema['properties']) ? schema['properties'] : {};
  if (Array.isArray(schema['required'])) {
    for (const key of schema['required']) {
      if (typeof key !== 'string' || !(key in value)) return false;
    }
  }
  if (schema['additionalProperties'] === false) {
    for (const key of Object.keys(value)) {
      if (!(key in properties)) return false;
    }
  }
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (key in value && !validates(value[key], propertySchema)) return false;
  }
  return true;
}

function readCompletionUsage(value: unknown): CompletionUsage {
  const usage =
    isRecord(value) && isRecord(value['usage']) ? value['usage'] : {};
  return {
    inputTokens:
      typeof usage['prompt_tokens'] === 'number' ? usage['prompt_tokens'] : 0,
    outputTokens:
      typeof usage['completion_tokens'] === 'number'
        ? usage['completion_tokens']
        : 0,
    costUsd: readGatewayCostUsdFromCompletion(value),
  };
}

function parseCompletion(
  value: unknown,
  usage: CompletionUsage,
): CompletionResult {
  if (!isRecord(value) || !Array.isArray(value['choices'])) {
    throw new Error('AI Gateway returned an invalid chat completion');
  }
  const first = value['choices'][0];
  if (!isRecord(first) || !isRecord(first['message'])) {
    throw new Error('AI Gateway returned no chat completion message');
  }
  const content = first['message']['content'];
  if (typeof content !== 'string') {
    throw new Error('AI Gateway returned non-text completion content');
  }
  return {
    content,
    finishReason:
      typeof first['finish_reason'] === 'string'
        ? first['finish_reason']
        : null,
    ...usage,
  };
}

export class GatewayLlmJson implements LlmJson {
  constructor(
    private readonly retryDependencies: RetryDependencies = {},
    private readonly requestPolicy?: GatewayRequestPolicy,
  ) {}

  async complete<T>(input: {
    signal?: AbortSignal;
    model: string;
    system: string;
    user: string;
    schema: object;
    maxTokens?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
    beforeRequest?: () => Promise<void>;
  }): Promise<{
    value: T;
    inputTokens: number;
    outputTokens: number;
    attempts: number;
    costUsd?: number;
  }> {
    const signal = input.signal ?? this.requestPolicy?.signal;
    const policy: GatewayRequestPolicy = {
      timeoutMs: MEMORY_CONSTANTS.GATEWAY_LLM_TIMEOUT_MS,
      maxRetries: MEMORY_CONSTANTS.LLM_RETRIES,
      ...this.requestPolicy,
      signal,
      ...(input.beforeRequest === undefined
        ? {}
        : { beforeRequest: input.beforeRequest }),
    };
    const budgetRequestsAtStart = this.requestPolicy?.budget?.usedRequests ?? 0;
    let acquired = false;
    let attempts = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let completeCost = true;
    try {
      await acquire(signal);
      acquired = true;
      let repair: 'none' | 'prompt' | 'truncation' = 'none';
      for (;;) {
        const user =
          repair === 'prompt'
            ? `${input.user}\n\nYour previous response was not valid JSON for the schema. Respond again with ONLY the JSON.`
            : input.user;
        const maxTokens =
          repair === 'truncation' && input.maxTokens !== undefined
            ? input.maxTokens * 2
            : input.maxTokens;
        const payload = await fetchGatewayWithRetry(
          '/chat/completions',
          {
            model: input.model,
            stream: false,
            messages: [
              { role: 'system', content: input.system },
              { role: 'user', content: user },
            ],
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'memory_response', schema: input.schema },
            },
            ...(input.reasoningEffort === undefined
              ? {}
              : { reasoning_effort: input.reasoningEffort }),
            ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
          },
          this.retryDependencies,
          policy,
        );
        const completionUsage = readCompletionUsage(payload);
        attempts += 1;
        inputTokens += completionUsage.inputTokens;
        outputTokens += completionUsage.outputTokens;
        if (completionUsage.costUsd === undefined) completeCost = false;
        else costUsd += completionUsage.costUsd;
        const completion = parseCompletion(payload, completionUsage);
        try {
          const parsed: T = JSON.parse(completion.content);
          if (!validates(parsed, input.schema)) {
            throw new Error('Completion did not match the JSON schema');
          }
          return {
            value: parsed,
            inputTokens,
            outputTokens,
            attempts,
            ...(completeCost ? { costUsd } : {}),
          };
        } catch (error) {
          if (repair !== 'none') {
            if (
              error instanceof SyntaxError &&
              completion.finishReason === 'length'
            ) {
              throw new LlmResponseTruncatedError(
                'AI Gateway response was truncated before its JSON completed',
              );
            }
            throw error instanceof Error ? error : new Error(String(error));
          }
          repair =
            error instanceof SyntaxError &&
            completion.finishReason === 'length' &&
            input.maxTokens !== undefined
              ? 'truncation'
              : 'prompt';
        }
      }
    } catch (error) {
      if (this.requestPolicy === undefined) throw error;
      if (error instanceof LlmCompletionError) throw error;
      throw new LlmCompletionError(error, {
        inputTokens,
        outputTokens,
        gatewayRequests:
          this.requestPolicy?.budget === undefined
            ? attempts
            : this.requestPolicy.budget.usedRequests - budgetRequestsAtStart,
        ...(attempts > 0 && completeCost ? { costUsd } : {}),
      });
    } finally {
      if (acquired) release();
    }
  }
}
