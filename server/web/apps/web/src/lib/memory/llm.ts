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
  // Wait for a slot; the releaser hands its slot directly to us without
  // decrementing, so activeCompletions already accounts for this holder.
  await new Promise<void>((resolve, reject) => {
    const waiter: CompletionWaiter = {
      resume: () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      },
    };
    const cancel = (): void => {
      const index = waiters.indexOf(waiter);
      // `release()` already transferred the slot and removed the listener.
      if (index === -1) return;
      waiters.splice(index, 1);
      signal?.removeEventListener('abort', cancel);
      reject(new GatewayRequestCancelledError('AI Gateway request cancelled'));
    };
    waiters.push(waiter);
    signal?.addEventListener('abort', cancel, { once: true });
    // Abort can race the initial check and listener registration.
    if (signal?.aborted) cancel();
  });
}

function release(): void {
  const next = waiters.shift();
  if (next !== undefined) {
    // Transfer the slot to the next waiter instead of freeing it, so the
    // active count never dips below the true number of in-flight holders.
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

  /**
   * `maxTokens` is a budget the truncation repair may DOUBLE, so callers must
   * size it with headroom for one doubling rather than at a model's output
   * ceiling. A doubled value the model rejects turns a recoverable truncation
   * into an HTTP 400 from the gateway.
   */
  async complete<T>(input: {
    signal?: AbortSignal;
    model: string;
    system: string;
    user: string;
    schema: object;
    maxTokens?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
    /** Awaited before every gateway request this call sends, repairs and retries included. */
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
      // Usage is CUMULATIVE across attempts: the JSON-repair retry is a second
      // billable gateway request, so budget/cost consumers must see the sum of
      // every attempt's tokens, not just the final attempt's. `attempts`
      // exposes how many billable requests backed this one complete() call.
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
            // json_schema instead of json_object: the gpt-5.6 family rejects
            // response_format json_object with HTTP 400 at the AI Gateway.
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
        // A successful gateway request may still carry a malformed completion
        // envelope. Capture its billable usage before validating `choices` so
        // the error path cannot silently turn a paid response into zero usage.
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
          // Only choose the truncation repair when the budget can actually
          // grow. Without a caller-supplied `maxTokens` there is nothing to
          // double and the truncation branch also drops the repair prompt, so
          // the retry would be a byte-identical replay of the request that
          // just truncated — a second billable call guaranteed to fail the
          // same way. Falling through to the prompt repair at least changes
          // the request.
          repair =
            error instanceof SyntaxError &&
            completion.finishReason === 'length' &&
            input.maxTokens !== undefined
              ? 'truncation'
              : 'prompt';
        }
      }
    } catch (error) {
      // Existing memory callers retain their exact error contract. The
      // usage-carrying wrapper is opt-in with the digest-specific request
      // policy so memory retry/alert grouping remains unchanged.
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
