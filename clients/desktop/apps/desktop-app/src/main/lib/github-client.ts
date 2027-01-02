import type { Octokit } from '@octokit/rest';
import {
  getGitHubBroker,
  type GitHubBrokerRequestOptions,
  type GitHubRawResponse,
} from './github-broker';
import type { GitHubHeaders } from '@canopy/core-runtime/node/github/broker/rate-limit';
import type { GitHubBrokerCredentialLease } from './github-broker/credential-port';

export interface GitHubClientEnqueueOptions<T = unknown> {
  operation?: GitHubBrokerRequestOptions['operation'];
  idempotency?: GitHubBrokerRequestOptions['idempotency'];
  timeoutMs?: number;
  signal?: AbortSignal;
  resourceKey?: string;
  conditional?: boolean;
  isCachedData?: (value: unknown) => value is T;
  credential?: GitHubBrokerCredentialLease;
  resource?: GitHubBrokerRequestOptions['resource'];
  caller?: string;
}

export interface GitHubClient {
  enqueue<T>(
    fn: (
      octokit: Octokit,
      conditionalHeaders: Record<string, string>,
    ) => Promise<T>,
    priority?: 'high' | 'normal',
    options?: GitHubClientEnqueueOptions<T>,
  ): Promise<T>;
}

function responseMetadata(value: unknown): {
  status: number;
  headers?: GitHubHeaders;
} {
  if (!value || typeof value !== 'object') return { status: 200 };
  const status = 'status' in value ? value.status : undefined;
  const headers = 'headers' in value ? value.headers : undefined;
  return {
    status: typeof status === 'number' ? status : 200,
    ...(isGitHubHeaders(headers) ? { headers } : {}),
  };
}

function isGitHubHeaders(value: unknown): value is GitHubHeaders {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (entry) =>
        entry === undefined ||
        typeof entry === 'string' ||
        typeof entry === 'number' ||
        (Array.isArray(entry) &&
          entry.every((item) => typeof item === 'string')),
    )
  );
}

export function getGitHubClient(): GitHubClient {
  const broker = getGitHubBroker();

  return {
    async enqueue<T>(
      fn: (
        octokit: Octokit,
        conditionalHeaders: Record<string, string>,
      ) => Promise<T>,
      priority: 'high' | 'normal' = 'normal',
      options: GitHubClientEnqueueOptions<T> = {},
    ): Promise<T> {
      const operation = options.operation ?? 'read';
      const result = await broker.execute<T>(
        async (octokit, conditionalHeaders): Promise<GitHubRawResponse<T>> => {
          const value = await fn(octokit, conditionalHeaders);
          const metadata = responseMetadata(value);
          return { ...metadata, data: value };
        },
        {
          priority: priority === 'high' ? 'interactive' : 'background',
          operation,
          idempotency: options.idempotency ?? 'safe',
          timeoutMs: options.timeoutMs ?? 30_000,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.resourceKey ? { resourceKey: options.resourceKey } : {}),
          ...(options.conditional !== undefined
            ? { conditional: options.conditional }
            : {}),
          ...(options.isCachedData
            ? { isCachedData: options.isCachedData }
            : {}),
          ...(options.credential ? { credential: options.credential } : {}),
          ...(options.resource ? { resource: options.resource } : {}),
          ...(options.caller ? { caller: options.caller } : {}),
        },
      );
      return result.data;
    },
  };
}
