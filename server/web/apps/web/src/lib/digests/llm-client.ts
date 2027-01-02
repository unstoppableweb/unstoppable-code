import { GatewayLlmJson } from '@/lib/ai-gateway/llm';
import type {
  GatewayRequestBudget,
  RetryDependencies,
} from '@/lib/ai-gateway/gateway';
import {
  DEFAULT_DIGEST_LLM_MAX_REQUESTS_PER_MODEL,
  digestLlmRequestTimeoutMs,
} from './config';

export interface DigestLlmJson {
  complete<T>(input: {
    model: string;
    system: string;
    user: string;
    schema: object;
    maxTokens?: number;
    reasoningEffort?: 'low' | 'medium' | 'high';
  }): Promise<{
    value: T;
    inputTokens: number;
    outputTokens: number;
    attempts: number;
    costUsd?: number;
  }>;
}

export interface DigestLlmClientSession {
  llm: DigestLlmJson;
  budget: GatewayRequestBudget;
}

export function createDigestLlmClient(
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    maxRequests?: number;
    retryDependencies?: RetryDependencies;
  } = {},
): DigestLlmClientSession {
  const budget: GatewayRequestBudget = {
    maxRequests:
      options.maxRequests ?? DEFAULT_DIGEST_LLM_MAX_REQUESTS_PER_MODEL,
    usedRequests: 0,
  };
  return {
    llm: new GatewayLlmJson(options.retryDependencies, {
      timeoutMs: options.timeoutMs ?? digestLlmRequestTimeoutMs(),
      maxRetries: 0,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      budget,
      typedErrors: true,
    }),
    budget,
  };
}
