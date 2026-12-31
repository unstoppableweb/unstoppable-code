import { createHmac, randomBytes } from 'node:crypto';
import {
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

/*
 * CAN-9912 L6 (Ruling 12:38, Ruling 13:12 / Mike 13:01:40Z): the
 * repositories the GitHub credential reaches, for
 * `core.integration.github.repositories.read`, moved from Electron main's
 * lib/github-repo-listing.ts with its limits: `GET /user/repos` for owned,
 * collaborator and organization-member repositories, most recently updated
 * first, 100 per page and 300 at most, 15 seconds a request and 30 a
 * lookup, cached for 60 seconds.
 *
 * The credential is resolved as the app's resolveGitHubCredential does: the
 * stored PAT first, then the `gh` sign-in's token whenever the PAT is not
 * available, the vault being locked or unavailable included. It is held in
 * memory only, for one request's authorization header, and zeroed after;
 * nothing logged, thrown or returned carries it. The cache and the broker's
 * quota are keyed by the credential's HMAC under a per-process key, so a
 * saved, removed or switched credential is a new key and Electron main
 * invalidates nothing.
 */

const API = 'https://api.github.com/user/repos';
const MAX_REPOS = 300;
const PAGE_SIZE = 100;
const CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const LOOKUP_TIMEOUT_MS = 30_000;
const CALLER = 'core-integration-github-repositories';

type Snapshot = CoreIntegrationGitHubRepositoriesReadResult;

/**
 * The stored PAT as the vault's credential authority answers it: the
 * `github-api` resolution of a `GitHubCredentialSource`, by its shape only,
 * so this file takes no dependency on the Git policy.
 */
export interface GitHubListingPatSource {
  resolve(purpose: 'github-api'): Promise<
    | {
        readonly kind: 'available';
        /** Owned by the listing, which zeroes it. */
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

/** Where the listing's credential comes from, in this order. */
export interface GitHubRepositoryListingCredentials {
  /** The stored PAT (the vault's credential authority): always asked first. */
  readonly pat: GitHubListingPatSource;
  /** The `gh` sign-in, asked whenever the stored PAT is not available. */
  readonly githubCli?: {
    /**
     * A fresh copy of its token, which the listing zeroes; `null` when `gh`
     * has none or the desktop holds a PAT (main reads as that PAT then).
     */
    token(): Promise<Uint8Array | null>;
    /**
     * Asked again right before a request goes out under `gh`: `false` once
     * the desktop holds a PAT, and the request is refused as stale.
     */
    stillServes(): Promise<boolean>;
  };
}

/**
 * The host's side of one listing request, as the daemon's GitHub read
 * transport is for the pull request reads: it sends `GET url` to GitHub with
 * `material` as the request's credential header, built by the host, never
 * here. It must read `material` before it returns, since the listing zeroes
 * it right after; it keeps no copy.
 */
export type GitHubListingSend = (request: {
  readonly url: string;
  readonly material: Uint8Array;
  readonly signal: AbortSignal;
}) => Promise<Response>;

/** One credential: its bytes and how to use them under its own admission. */
interface Credential {
  readonly material: Uint8Array;
  use<T>(send: (material: Uint8Array) => T): Promise<T | null>;
}

/** A broker error, so the broker answers it at once and never retries it. */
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

/** GitHub's answer other than 200: its status and quota headers only. */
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

/** The quota and pause headers the broker reads, and no other. */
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

/** One listed repository, or `null` when GitHub's row lacks a field. */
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

/** A failure as a fixed-text request error; no cause rides on it. */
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
  /** Drops stored snapshots only, for heap pressure. */
  clear(): void;
  shutdown(): void;
}

export function createGitHubRepositoryListing(options: {
  readonly credentials: GitHubRepositoryListingCredentials;
  /** Spend summaries, which carry no credential. */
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

  // One scheduler, quota ledger and pause state per credential scope.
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

  /** One page under the credential of `scope`, resolved for this request. */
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
            // Another account's request would spend its quota and cache.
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
          // A fresh error: nothing of the request rides on it.
          throw new Error('The GitHub request failed.');
        } finally {
          credential.material.fill(0);
        }
        // The credential changed since the lookup began.
        if (sent === null)
          throw new GitHubBrokerCredentialResetError('credential_reset');
        let response: Response;
        try {
          response = await sent.response;
        } catch {
          // A fresh error: nothing of the request rides on it.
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
  ): Promise<unknown[]> {
    const results: unknown[] = [];
    for (let number = 1; results.length < MAX_REPOS; number += 1) {
      const batch = await page(scope, number, signal);
      if (!Array.isArray(batch))
        throw new GitHubBrokerError(
          'invalid_response',
          'GitHub returned no repository list.',
        );
      if (batch.length === 0) break;
      for (const repo of batch) {
        results.push(repo);
        if (results.length >= MAX_REPOS) break;
      }
      if (batch.length < PAGE_SIZE) break;
    }
    return results;
  }

  const lookup = (scope: string): Promise<Snapshot> => {
    // One read per scope, shared; a caller's abort does not end it.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, LOOKUP_TIMEOUT_MS);
    timer.unref?.();
    const read = fetchRepositories(scope, controller.signal)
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

/**
 * `core.integration.github.repositories.read` (CAN-9912 L6) for a host that
 * reads GitHub itself. One credential path for every caller the op's grant
 * admits (Ruling 13:51): the stored PAT, then `gh`; no per-client gate.
 */
export function createCoreIntegrationGitHubRepositoriesModule(options: {
  readonly credentials: GitHubRepositoryListingCredentials;
  readonly log: (message: string) => void;
  readonly send: GitHubListingSend;
}): {
  readonly module: RuntimeModule;
  /** The listing the module serves, for the same host's other readers. */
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
          _params,
          context,
        ) => {
          try {
            return await listing.read(context.signal);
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
