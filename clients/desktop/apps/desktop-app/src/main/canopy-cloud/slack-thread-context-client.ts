import {
  SLACK_THREAD_CONTEXT_FILE_PATH,
  SLACK_THREAD_CONTEXT_PATH,
  SLACK_THREAD_FILE_CLIENT_TIMEOUT_MS,
  SLACK_THREAD_READ_CLIENT_TIMEOUT_MS,
  isSlackThreadContextRefusal,
  slackThreadFileResponseSchema,
  slackThreadReadResponseSchema,
  type SlackThreadContextRefusal,
  type SlackThreadFileRequest,
  type SlackThreadFileResponse,
  type SlackThreadReadRequest,
  type SlackThreadReadResponse,
} from '@canopy/protocol/slack-thread-context';
import type { z } from 'zod';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

export type SlackThreadContextFailure =
  | {
      readonly kind: 'refused';
      readonly code: SlackThreadContextRefusal;
      readonly retryAfterMs?: number;
    }
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'route_missing' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'network' }
  | { readonly kind: 'invalid_response' };

export type SlackThreadContextOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: SlackThreadContextFailure };

export interface SlackThreadContextClient {
  read(
    request: SlackThreadReadRequest,
    signal?: AbortSignal,
  ): Promise<SlackThreadContextOutcome<SlackThreadReadResponse>>;
  openFile(
    request: SlackThreadFileRequest,
    signal?: AbortSignal,
  ): Promise<SlackThreadContextOutcome<SlackThreadFileResponse>>;
}

export type SlackThreadContextTransport = (
  pathname: string,
  init: {
    method: 'POST';
    body: string;
    signal: AbortSignal;
    timeoutMs: number;
  },
) => Promise<unknown>;

const TRANSPORT_BACKSTOP_MS = 1_000;

function failureFromError(
  error: unknown,
  aborted: boolean,
): SlackThreadContextFailure {
  if (aborted) return { kind: 'timeout' };
  if (!(error instanceof CanopyCloudClientError)) return { kind: 'network' };
  switch (error.code) {
    case 'cloud-not-configured':
    case 'missing-api-key':
      return { kind: 'signed_out' };
    case 'network-error':
      return { kind: 'network' };
    case 'invalid-response':
    case 'unsupported-capability':
      return { kind: 'invalid_response' };
    case 'http-error':
      break;
  }
  if (error.serverCode !== undefined) {
    if (!isSlackThreadContextRefusal(error.serverCode))
      return { kind: 'invalid_response' };
    return {
      kind: 'refused',
      code: error.serverCode,
      ...(error.retryAfterMs !== undefined
        ? { retryAfterMs: error.retryAfterMs }
        : {}),
    };
  }
  if (error.status === 404) return { kind: 'route_missing' };
  if (error.status !== undefined && error.status >= 500)
    return { kind: 'network' };
  return { kind: 'invalid_response' };
}

export async function postSlackThreadRoute<Schema extends z.ZodType>(
  transport: SlackThreadContextTransport,
  pathname: string,
  body: unknown,
  schema: Schema,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<SlackThreadContextOutcome<z.output<Schema>>> {
  if (signal?.aborted) return { ok: false, failure: { kind: 'timeout' } };
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const raw = await transport(pathname, {
      method: 'POST',
      body: JSON.stringify(body),
      signal: combined,
      timeoutMs: timeoutMs + TRANSPORT_BACKSTOP_MS,
    });
    const parsed = schema.safeParse(raw);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, failure: { kind: 'invalid_response' } };
  } catch (error) {
    return {
      ok: false,
      failure: failureFromError(error, combined.aborted),
    };
  }
}

const defaultTransport: SlackThreadContextTransport = (pathname, init) =>
  requestCanopyCloudJson<unknown>(pathname, init);

export function createSlackThreadContextClient(): SlackThreadContextClient {
  return {
    read: (request, signal) =>
      postSlackThreadRoute(
        defaultTransport,
        SLACK_THREAD_CONTEXT_PATH,
        request,
        slackThreadReadResponseSchema,
        SLACK_THREAD_READ_CLIENT_TIMEOUT_MS,
        signal,
      ),
    openFile: (request, signal) =>
      postSlackThreadRoute(
        defaultTransport,
        SLACK_THREAD_CONTEXT_FILE_PATH,
        request,
        slackThreadFileResponseSchema,
        SLACK_THREAD_FILE_CLIENT_TIMEOUT_MS,
        signal,
      ),
  };
}
