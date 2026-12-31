import { MEMORY_CONSTANTS } from '@canopy/memory-engine';

const DEFAULT_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1';

export interface RetryDependencies {
  random?: () => number;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

export interface GatewayRequestBudget {
  maxRequests: number;
  usedRequests: number;
}

export interface GatewayRequestPolicy {
  timeoutMs: number;
  maxRetries: number;
  signal?: AbortSignal;
  budget?: GatewayRequestBudget;
  typedErrors?: boolean;
  beforeRequest?: () => Promise<void>;
}

export class GatewayRequestTimeoutError extends Error {
  override name = 'GatewayRequestTimeoutError';
}

export class GatewayRequestCancelledError extends Error {
  override name = 'GatewayRequestCancelledError';
}

export class GatewayRequestBudgetExceededError extends Error {
  override name = 'GatewayRequestBudgetExceededError';
}

export class GatewayConfigurationError extends Error {
  override name = 'GatewayConfigurationError';
}

export class GatewayTransportError extends Error {
  override name = 'GatewayTransportError';

  constructor(public readonly gatewayCause: unknown) {
    super(
      gatewayCause instanceof Error
        ? `AI Gateway transport failed: ${gatewayCause.message}`
        : 'AI Gateway transport failed',
    );
  }
}

export class GatewayHttpError extends Error {
  override name = 'GatewayHttpError';

  constructor(public readonly status: number) {
    super(`AI Gateway request failed with HTTP ${status}`);
  }
}

export function gatewayHttpStatus(error: unknown): number | undefined {
  if (error instanceof GatewayHttpError) return error.status;
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof error.status === 'number'
  ) {
    return error.status;
  }
  return undefined;
}

export function gatewayBaseUrl(): string {
  return (
    process.env.AI_GATEWAY_BASE_URL?.trim() || DEFAULT_GATEWAY_BASE_URL
  ).replace(/\/+$/, '');
}

export function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function memoryGatewayApiKey(): string {
  return requireEnvironment('MEMORY_AI_GATEWAY_API_KEY');
}

function defaultSleep(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      reject(new GatewayRequestCancelledError('AI Gateway request cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, milliseconds);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

export async function fetchGatewayWithRetry(
  path: string,
  body: object,
  dependencies: RetryDependencies = {},
  policy: GatewayRequestPolicy = {
    timeoutMs: MEMORY_CONSTANTS.GATEWAY_LLM_TIMEOUT_MS,
    maxRetries: MEMORY_CONSTANTS.LLM_RETRIES,
  },
): Promise<unknown> {
  const random = dependencies.random ?? Math.random;
  const sleep = (milliseconds: number, signal?: AbortSignal): Promise<void> => {
    const implementation = dependencies.sleep ?? defaultSleep;
    return signal === undefined
      ? implementation(milliseconds)
      : implementation(milliseconds, signal);
  };
  const throwIfCancelled = (): void => {
    if (policy.signal?.aborted) {
      throw new GatewayRequestCancelledError('AI Gateway request cancelled');
    }
  };
  for (let retry = 0; ; retry += 1) {
    throwIfCancelled();
    if (policy.beforeRequest !== undefined) {
      await policy.beforeRequest();
      throwIfCancelled();
    }
    if (
      policy.budget !== undefined &&
      policy.budget.usedRequests >= policy.budget.maxRequests
    ) {
      throw new GatewayRequestBudgetExceededError(
        `AI Gateway request budget of ${policy.budget.maxRequests} exhausted`,
      );
    }
    let apiKey: string;
    try {
      apiKey = memoryGatewayApiKey();
    } catch (error) {
      if (!policy.typedErrors) throw error;
      throw new GatewayConfigurationError(
        error instanceof Error
          ? error.message
          : 'AI Gateway configuration is invalid',
      );
    }
    if (policy.budget !== undefined) policy.budget.usedRequests += 1;
    const controller = new AbortController();
    let abortCause: 'timeout' | 'cancelled' | null = null;
    const cancel = (): void => {
      abortCause = 'cancelled';
      controller.abort(policy.signal?.reason);
    };
    policy.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => {
      abortCause = 'timeout';
      controller.abort();
    }, policy.timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      policy.signal?.removeEventListener('abort', cancel);
    };
    let response: Response;
    try {
      response = await fetch(`${gatewayBaseUrl()}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.ok) {
        return await response.json();
      }
    } catch (error) {
      cleanup();
      if (abortCause === 'cancelled' || policy.signal?.aborted) {
        throw new GatewayRequestCancelledError('AI Gateway request cancelled');
      }
      if (abortCause === 'timeout') {
        if (retry >= policy.maxRetries) {
          if (!policy.typedErrors) {
            throw error instanceof Error ? error : new Error(String(error));
          }
          throw new GatewayRequestTimeoutError(
            `AI Gateway request timed out after ${policy.timeoutMs}ms`,
          );
        }
        await sleep(random() * (1000 * 4 ** retry), policy.signal);
        continue;
      }
      if (retry >= policy.maxRetries) {
        if (policy.typedErrors) throw new GatewayTransportError(error);
        throw error instanceof Error ? error : new Error(String(error));
      }
      await sleep(random() * (1000 * 4 ** retry), policy.signal);
      continue;
    } finally {
      cleanup();
    }
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || retry >= policy.maxRetries) {
      if (policy.typedErrors || response.status === 402) {
        throw new GatewayHttpError(response.status);
      }
      throw Object.assign(
        new Error(`AI Gateway request failed with HTTP ${response.status}`),
        { status: response.status },
      );
    }
    const baseDelay = 1000 * 4 ** retry;
    await sleep(random() * baseDelay, policy.signal);
  }
}
