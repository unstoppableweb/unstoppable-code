import { createHmac, randomBytes } from 'node:crypto';
import {
  CORE_INTEGRATION_GITHUB_REPOSITORIES_PAGE_SIZE,
  CORE_INTEGRATION_GITHUB_REPOSITORIES_QUERY_DEFINITIONS,
  type CoreIntegrationGitHubRepositoriesReadResult,
  type CoreIntegrationGitHubRepositoryAccess,
  type CoreIntegrationGitHubRepositorySummary,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { createGitHubBroker, type GitHubBroker } from './broker/broker';
import {
  GitHubBrokerCredentialResetError,
  GitHubBrokerError,
  isGitHubBrokerError,
} from './broker/errors';
import type { GitHubHeaders } from './broker/rate-limit';
import { gitHubFailure } from './github-errors';
import { GitHubRequestError } from './request-handle';

const API = 'https://api.github.com/user/repos';
const PAGE_SIZE = 100;
const CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const NEXT_PAGE_TIMEOUT_MS = 30_000;
const CALLER = 'core-integration-github-repositories';

type Snapshot = CoreIntegrationGitHubRepositoriesReadResult;

export interface GitHubListingPatSource {
  resolve(purpose: 'github-api'): Promise<
    | {
        readonly kind: 'available';
        readonly material: Uint8Array;
        admit<T>(
          use: () => T,
        ): Promise<
          | { readonly kind: 'admitted'; readonly value: T }
          | { readonly kind: 'refused' }
        >;
      }
    | { readonly kind: 'absent' | 'blocked' }
  >;
}

export interface GitHubRepositoryListingCredentials {
  readonly pat: GitHubListingPatSource;
  readonly githubCli?: {
    token(): Promise<Uint8Array | null>;
    stillServes(): Promise<boolean>;
  };
}

export type GitHubListingSend = (request: {
  readonly url: string;
  readonly material: Uint8Array;
  readonly signal: AbortSignal;
}) => Promise<Response>;

interface Credential {
  readonly material: Uint8Array;
  use<T>(send: (material: Uint8Array) => T): Promise<T | null>;
}

function notAuthenticated(): GitHubBrokerError {
  return new GitHubBrokerError(
    'not_authenticated',
    'The daemon has no GitHub credential to read with.',
  );
}

async function resolveCredential(
  credentials: GitHubRepositoryListingCredentials,
): Promise<Credential> {
  let pat: Awaited<ReturnType<GitHubListingPatSource['resolve']>> | null;
  try {
    pat = await credentials.pat.resolve('github-api');
  } catch {
    pat = null;
  }
  if (pat?.kind === 'available') {
    const resolved = pat;
    const { material } = resolved;
    return {
      material,
      use: async (send) => {
        const admitted = await resolved.admit(() => send(material));
        return admitted.kind === 'admitted' ? admitted.value : null;
      },
    };
  }
  const cli = credentials.githubCli;
  const material = await cli?.token().catch(() => null);
  if (!cli || !material) throw notAuthenticated();
  return {
    material,
    use: async (send) =>
      (await cli.stillServes().catch(() => false)) ? send(material) : null,
  };
}

class GitHubListingResponseError extends Error {
  readonly status: number;
  readonly response: {
    readonly status: number;
    readonly headers: GitHubHeaders;
  };
  constructor(status: number, headers: GitHubHeaders) {
    super(`GitHub responded with ${status}.`);
    this.name = 'GitHubListingResponseError';
    this.status = status;
    this.response = { status, headers };
  }
}

function quotaHeaders(response: Response): GitHubHeaders {
  const headers: GitHubHeaders = {};
  response.headers.forEach((value, name) => {
    if (
      name.startsWith('x-ratelimit-') ||
      name === 'retry-after' ||
      name === 'date'
    )
      headers[name] = value;
  });
  return headers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

function rowOf(item: unknown): {
  repo: CoreIntegrationGitHubRepositorySummary;
  access: CoreIntegrationGitHubRepositoryAccess;
} | null {
  if (!isRecord(item) || !isRecord(item.owner)) return null;
  const fullName = text(item.full_name);
  const ownerLogin = text(item.owner.login);
  const name = text(item.name);
  const cloneUrl = text(item.clone_url);
  const sshUrl = text(item.ssh_url);
  const htmlUrl = text(item.html_url);
  const defaultBranch = text(item.default_branch);
  if (
    fullName === null ||
    ownerLogin === null ||
    name === null ||
    cloneUrl === null ||
    sshUrl === null ||
    htmlUrl === null ||
    defaultBranch === null
  )
    return null;
  const updatedAt = text(item.updated_at);
  const permissions = isRecord(item.permissions) ? item.permissions : {};
  return {
    repo: {
      fullName,
      ownerLogin,
      name,
      description: text(item.description),
      cloneUrl,
      sshUrl,
      htmlUrl,
      isPrivate: item.private === true,
      isFork: item.fork === true,
      isArchived: item.archived === true,
      defaultBranch,
      updatedAt,
    },
    access: {
      fullName,
      htmlUrl,
      permissions: {
        pull: permissions.pull === true,
        push: permissions.push === true,
        admin: permissions.admin === true,
      },
      updatedAt,
    },
  };
}

const REQUEST_CODES = {
  not_authenticated: 'not_authenticated',
  credential_reset: 'not_authenticated',
  not_found: 'not_found',
  permission_denied: 'not_found',
  rate_limited: 'rate_limited',
  timeout: 'timeout',
  cancelled: 'cancelled',
  shutdown: 'unavailable',
  network: 'unavailable',
  server_error: 'unavailable',
  invalid_response: 'invalid_response',
} as const;

function requestError(error: unknown): GitHubRequestError {
  if (error instanceof GitHubRequestError) return error;
  if (!isGitHubBrokerError(error))
    return new GitHubRequestError('unavailable', 'The GitHub read failed.');
  return new GitHubRequestError(REQUEST_CODES[error.code], error.message, {
    ...(error.code === 'rate_limited' && error.retryAt !== undefined
      ? { retryAfterMs: Math.max(0, error.retryAt - Date.now()) }
      : {}),
  });
}

export interface GitHubRepositoryListing {
  read(signal: AbortSignal): Promise<Snapshot>;
  clear(): void;
  shutdown(): void;
}

export function createGitHubRepositoryListing(options: {
  readonly credentials: GitHubRepositoryListingCredentials;
  readonly log: (message: string) => void;
  readonly send: GitHubListingSend;
  readonly now?: () => number;
}): GitHubRepositoryListing {
  const { send } = options;
  const now = options.now ?? Date.now;
  const scopeKey = randomBytes(32);
  const scopeOf = (material: Uint8Array): string =>
    createHmac('sha256', scopeKey).update(material).digest('hex');
  const cached = new Map<string, { snapshot: Snapshot; at: number }>();
  const pending = new Map<string, Promise<Snapshot>>();
  let sequence = 0;

  const brokers = new Map<string, GitHubBroker<object>>();
  const lease = Object.freeze({});
  const brokerFor = (scope: string): GitHubBroker<object> => {
    const found = brokers.get(scope);
    if (found) return found;
    const created = createGitHubBroker<object>({
      credentials: {
        defaultLease: Object.freeze({}),
        verify: () => Promise.resolve(),
        scopeId: () => 'github-api',
        isDefault: (candidate) => candidate !== lease,
      },
      client: { create: () => ({}) },
      invalidateTokenCache: () => undefined,
      logMainProcessInfo: options.log,
    });
    brokers.set(scope, created);
    if (brokers.size > 8) {
      const oldest = brokers.keys().next();
      if (!oldest.done) {
        brokers.get(oldest.value)?.shutdown();
        brokers.delete(oldest.value);
      }
    }
    return created;
  };

  async function page(
    scope: string,
    number: number,
    signal: AbortSignal,
  ): Promise<unknown> {
    const result = await brokerFor(scope).execute(
      async () => {
        const credential = await resolveCredential(options.credentials);
        let sent: { readonly response: Promise<Response> } | null;
        try {
          sent = await credential.use((material) => {
            if (scopeOf(material) !== scope) return null;
            const url = new URL(API);
            url.searchParams.set(
              'affiliation',
              'owner,collaborator,organization_member',
            );
            url.searchParams.set('sort', 'updated');
            url.searchParams.set('per_page', String(PAGE_SIZE));
            url.searchParams.set('page', String(number));
            const response = send({
              url: url.toString(),
              material,
              signal: AbortSignal.any([
                signal,
                AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              ]),
            });
            response.catch(() => undefined);
            return { response };
          });
        } catch {
          throw new Error('The GitHub request failed.');
        } finally {
          credential.material.fill(0);
        }
        if (sent === null)
          throw new GitHubBrokerCredentialResetError('credential_reset');
        let response: Response;
        try {
          response = await sent.response;
        } catch {
          const failure = new Error('The GitHub request failed.');
          failure.name = signal.aborted ? 'AbortError' : 'GitHubListingError';
          throw failure;
        }
        const headers = quotaHeaders(response);
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          throw new GitHubListingResponseError(response.status, headers);
        }
        let data: unknown;
        try {
          data = await response.json();
        } catch {
          throw new GitHubBrokerError(
            'invalid_response',
            'GitHub returned an unreadable response.',
          );
        }
        return { status: 200, headers, data };
      },
      {
        priority: 'interactive',
        operation: 'read',
        idempotency: 'safe',
        timeoutMs: REQUEST_TIMEOUT_MS,
        signal,
        credential: lease,
        resource: 'core',
        caller: CALLER,
      },
    );
    return result.data;
  }

  async function fetchRepositories(
    scope: string,
    signal: AbortSignal,
    onPage: () => void,
  ): Promise<unknown[]> {
    const found = new Map<string, unknown>();
    for (let number = 1; ; number += 1) {
      const batch = await page(scope, number, signal);
      if (!Array.isArray(batch))
        throw new GitHubBrokerError(
          'invalid_response',
          'GitHub returned no repository list.',
        );
      onPage();
      const known = found.size;
      for (const repo of batch) {
        const fullName = isRecord(repo) ? text(repo.full_name) : null;
        if (fullName !== null && !found.has(fullName))
          found.set(fullName, repo);
      }
      if (batch.length < PAGE_SIZE || found.size === known) break;
    }
    return Array.from(found.values());
  }

  const lookup = (scope: string): Promise<Snapshot> => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, NEXT_PAGE_TIMEOUT_MS);
    timer.unref?.();
    const read = fetchRepositories(scope, controller.signal, () => {
      timer.refresh();
    })
      .then((items): Snapshot => {
        const rows = items.flatMap((item) => rowOf(item) ?? []);
        sequence += 1;
        const snapshot: Snapshot = {
          snapshotId: `${sequence}.${now()}`,
          repos: rows.map((row) => row.repo),
          access: rows.map((row) => row.access),
        };
        cached.set(scope, { snapshot, at: now() });
        return snapshot;
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted)
          throw new GitHubRequestError(
            'timeout',
            'Timed out while loading repositories from GitHub.',
          );
        throw requestError(error);
      })
      .finally(() => {
        clearTimeout(timer);
        pending.delete(scope);
      });
    pending.set(scope, read);
    return read;
  };

  return {
    async read(signal) {
      signal.throwIfAborted();
      let credential: Credential;
      try {
        credential = await resolveCredential(options.credentials);
      } catch (error) {
        throw requestError(error);
      }
      const scope = scopeOf(credential.material);
      credential.material.fill(0);
      for (const [key, entry] of cached)
        if (key !== scope || now() - entry.at >= CACHE_TTL_MS)
          cached.delete(key);
      const hit = cached.get(scope);
      if (hit) return hit.snapshot;
      const read = pending.get(scope) ?? lookup(scope);
      return new Promise<Snapshot>((resolve, reject) => {
        const abort = (): void => {
          reject(
            new GitHubRequestError('cancelled', 'The read was cancelled.'),
          );
        };
        signal.addEventListener('abort', abort, { once: true });
        read.then(resolve, reject).finally(() => {
          signal.removeEventListener('abort', abort);
        });
      });
    },
    clear() {
      cached.clear();
    },
    shutdown() {
      for (const broker of brokers.values()) broker.shutdown();
      brokers.clear();
      cached.clear();
    },
  };
}

export function createCoreIntegrationGitHubRepositoriesModule(options: {
  readonly credentials: GitHubRepositoryListingCredentials;
  readonly log: (message: string) => void;
  readonly send: GitHubListingSend;
}): {
  readonly module: RuntimeModule;
  read(signal: AbortSignal): Promise<Snapshot>;
  clearCaches(): void;
  shutdown(): void;
} {
  const listing = createGitHubRepositoryListing({
    credentials: options.credentials,
    log: options.log,
    send: options.send,
  });
  const module = defineRuntimeModule({
    name: 'core.integration.github.repositories',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_INTEGRATION_GITHUB_REPOSITORIES_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.github.repositories.read': async (
          { offset = 0 },
          context,
        ) => {
          try {
            const snapshot = await listing.read(context.signal);
            const end = offset + CORE_INTEGRATION_GITHUB_REPOSITORIES_PAGE_SIZE;
            return {
              snapshotId: snapshot.snapshotId,
              repos: snapshot.repos.slice(offset, end),
              access: snapshot.access.slice(offset, end),
            };
          } catch (error) {
            throw gitHubFailure(error, {
              notAuthenticated: 'core.integration.notAuthenticated',
            });
          }
        },
      },
      instructions: {},
      streams: {},
    },
  });
  return {
    module,
    read: (signal) => listing.read(signal),
    clearCaches: () => listing.clear(),
    shutdown: () => listing.shutdown(),
  };
}
