// ---------------------------------------------------------------------------
// GitHub user-token client (REG-3025). Server-only.
//
// Every pull request call for a cloud worktree runs with the owner's own
// GitHub user token, so GitHub attributes writes to the user and refuses what
// the user may not do. This client carries the desktop broker's safe
// behaviors for those calls:
//
// - Conditional reads: a GET sends `If-None-Match` with the last ETag seen for
//   the same user and key, and a 304 answers from the cached body. GitHub does
//   not count a 304 against the primary rate limit.
// - In-flight dedupe: identical concurrent GETs for one user share a request.
//   There is no queue. A client opened with its own abort signal neither
//   joins nor offers a shared request.
// - Rate-limit pause: a primary or secondary limit pauses that user's calls
//   until GitHub's reset; calls during the pause fail at once with
//   `GitHubRateLimitedError` and never reach GitHub.
// - 401: reported to `onUnauthorized` (production: generation-fenced
//   NEEDS_REAUTH, REG-3020). A 403 without a rate limit is a missing App or
//   repository permission and never a reauth.
//
// State (cache, in-flight, pause) is per process and keyed by the Canopy user
// id and the GitHub credential (account and token generation), so a read
// started with one GitHub login never answers a client holding another. A new
// credential for a user starts from empty state. Callers put the repository
// and, for head-scoped reads, the commit SHA in the path, so a cache entry can
// never answer for another head. One 10 s deadline covers each request from
// sending it to reading its whole body. Writes are
// sent once, never cached, never retried, and never follow a redirect. Errors
// reuse `GitHubApiError` and never carry the token or a response body.
//
// The installation-token reads in `app-client.ts` and the provenance writer
// do not use this module, so they are unaffected when Cloud Git is off.
// ---------------------------------------------------------------------------

import {
  GitHubApiError,
  GitHubRateLimitedError,
  GitHubValidationError,
  githubUserApiBase,
} from './app-client';

const GITHUB_API_VERSION = '2022-11-28';
const REQUEST_TIMEOUT_MS = 10_000;
/** Upper bound on one buffered success body. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_CACHE_ENTRIES = 500;
/** An error body is read only to spot a rate-limit message. */
const MAX_ERROR_BODY_BYTES = 4096;
/** Pause used when GitHub signals a limit without saying for how long. */
const DEFAULT_RATE_LIMIT_PAUSE_MS = 60_000;
const RATE_LIMIT_MESSAGE = /secondary rate limit|rate limit exceeded/i;

export interface GitHubUserClientDeps {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  /** Defaults to `githubUserApiBase()` (the real API outside the e2e seam). */
  readonly apiBase?: string;
  /** Called once per 401 answer, before the error is thrown. */
  readonly onUnauthorized?: () => void;
  /** Cache entries kept per user. */
  readonly cacheEntries?: number;
  /** Largest success body read, in bytes. */
  readonly maxBodyBytes?: number;
  /**
   * Which GitHub credential the token is, such as account and generation.
   * State is never shared across credentials of one user.
   */
  readonly credentialKey?: string;
  /** Deadline for one request, body included. */
  readonly timeoutMs?: number;
  /**
   * Aborts every request of this client, with its per-request deadline: a
   * caller's own deadline (the usage-sync sweep's, REG-3026).
   */
  readonly signal?: AbortSignal;
}

export type GitHubUserWriteMethod = 'POST' | 'PUT' | 'PATCH';

export interface GitHubUserClient {
  /**
   * A conditional GET. `parse` validates the JSON body (also a cached one on
   * a 304) and may throw. `cacheKey` overrides the path as the cache key.
   */
  get<T>(
    path: string,
    parse: (body: unknown) => T,
    options?: { readonly cacheKey?: string },
  ): Promise<T>;
  /** One write. `parse` receives `null` for a 204. */
  send<T>(
    method: GitHubUserWriteMethod,
    path: string,
    body: unknown,
    parse: (body: unknown) => T,
  ): Promise<T>;
}

interface CachedBody {
  readonly etag: string;
  readonly body: unknown;
}

interface UserState {
  readonly credentialKey: string;
  readonly cache: Map<string, CachedBody>;
  readonly inFlight: Map<string, Promise<unknown>>;
  pausedUntil: number;
}

const states = new Map<number, UserState>();

/**
 * The user's state for this credential. A different credential replaces it;
 * a client already open keeps the state object it was created with.
 */
function stateFor(userId: number, credentialKey: string): UserState {
  let state = states.get(userId);
  if (state === undefined || state.credentialKey !== credentialKey) {
    state = {
      credentialKey,
      cache: new Map(),
      inFlight: new Map(),
      pausedUntil: 0,
    };
    states.set(userId, state);
  }
  return state;
}

function networkError(): GitHubApiError {
  return new GitHubApiError(
    'GitHub request failed: network',
    0,
    false,
    'network',
  );
}

function invalidResponse(status: number): GitHubApiError {
  return new GitHubApiError(
    `GitHub returned an unreadable response: ${status}`,
    status,
    false,
    'invalid-response',
  );
}

function tooLarge(status: number): GitHubApiError {
  return new GitHubApiError(
    'GitHub response is too large',
    status,
    false,
    'too-large',
  );
}

/** Settles with `promise`, or rejects as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(networkError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(networkError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Reads a body as UTF-8 text without ever buffering more than `maxBytes`: a
 * larger declared Content-Length is refused unread, and the stream is
 * cancelled as soon as the byte count passes the limit or `signal` aborts.
 */
async function readText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const ignore = (): undefined => undefined;
  const declared = response.headers.get('content-length');
  if (
    declared !== null &&
    /^[0-9]+$/.test(declared) &&
    Number(declared) > maxBytes
  ) {
    await response.body?.cancel().catch(ignore);
    throw tooLarge(response.status);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await untilAborted(reader.read(), signal);
      } catch {
        throw networkError();
      }
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > maxBytes) throw tooLarge(response.status);
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(ignore);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parseJson(text: string, status: number): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw invalidResponse(status);
  }
}

function messageOf(text: string): string | null {
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data !== 'object' || data === null) return null;
    const message: unknown = Reflect.get(data, 'message');
    return typeof message === 'string' ? message : null;
  } catch {
    return null;
  }
}

/** When GitHub accepts the next call, or null when this is not a limit. */
function rateLimitRetryAt(
  response: Response,
  errorText: string,
  now: number,
): number | null {
  const status = response.status;
  if (status !== 403 && status !== 429) return null;
  const retryAfter = Number(response.headers.get('retry-after'));
  if (response.headers.get('retry-after') !== null && retryAfter >= 0) {
    return now + retryAfter * 1000;
  }
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    return Number.isFinite(reset) && reset > 0
      ? reset * 1000
      : now + DEFAULT_RATE_LIMIT_PAUSE_MS;
  }
  const message = messageOf(errorText);
  if (
    status === 429 ||
    (message !== null && RATE_LIMIT_MESSAGE.test(message))
  ) {
    return now + DEFAULT_RATE_LIMIT_PAUSE_MS;
  }
  return null;
}

export function createGitHubUserClient(
  userId: number,
  token: string,
  deps: GitHubUserClientDeps,
): GitHubUserClient {
  const state = stateFor(userId, deps.credentialKey ?? '');
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const apiBase = deps.apiBase ?? githubUserApiBase();
  const cacheEntries = deps.cacheEntries ?? DEFAULT_CACHE_ENTRIES;
  const maxBodyBytes = deps.maxBodyBytes ?? MAX_BODY_BYTES;

  function assertNotPaused(): void {
    if (state.pausedUntil > deps.now()) {
      throw new GitHubRateLimitedError(
        'GitHub rate limit reached',
        429,
        new Date(state.pausedUntil),
      );
    }
  }

  /**
   * Sends one request and hands its response to `consume` under the same
   * deadline, so a body that stalls after the headers still times out.
   */
  async function exchange<T>(
    method: 'GET' | GitHubUserWriteMethod,
    path: string,
    options: { readonly body?: unknown; readonly etag?: string },
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': 'canopy-web',
    };
    if (options.etag !== undefined) headers['If-None-Match'] = options.etag;
    if (options.body !== undefined)
      headers['Content-Type'] = 'application/json';
    if (deps.signal?.aborted === true) throw networkError();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal =
      deps.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, deps.signal]);
    try {
      let response: Response;
      try {
        response = await deps.fetch(new URL(path, apiBase).toString(), {
          method,
          headers,
          body:
            options.body === undefined
              ? undefined
              : JSON.stringify(options.body),
          redirect: 'manual',
          signal,
        });
      } catch {
        throw networkError();
      }
      return await consume(response, signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Throws the typed error for a non-2xx, non-304 answer. */
  async function fail(
    response: Response,
    what: string,
    signal: AbortSignal,
  ): Promise<never> {
    let errorText = '';
    try {
      errorText = await readText(response, MAX_ERROR_BODY_BYTES, signal);
    } catch {
      // Too large or unreadable: classify from status and headers alone.
      errorText = '';
    }
    const retryAt = rateLimitRetryAt(response, errorText, deps.now());
    if (retryAt !== null) {
      state.pausedUntil = Math.max(state.pausedUntil, retryAt);
      throw new GitHubRateLimitedError(
        `GitHub ${what} failed: rate limited`,
        response.status,
        new Date(retryAt),
      );
    }
    if (response.status === 401) deps.onUnauthorized?.();
    if (response.status === 422) {
      throw new GitHubValidationError(`GitHub ${what} failed: 422`, 'invalid');
    }
    throw new GitHubApiError(
      `GitHub ${what} failed: ${response.status}`,
      response.status,
    );
  }

  async function fetchBody(path: string, key: string): Promise<unknown> {
    const cached = state.cache.get(key);
    return exchange(
      'GET',
      path,
      { etag: cached?.etag },
      async (response, signal) => {
        if (response.status === 304 && cached !== undefined) {
          // Refresh recency.
          state.cache.delete(key);
          state.cache.set(key, cached);
          return cached.body;
        }
        if (response.status < 200 || response.status >= 300) {
          return fail(response, 'read', signal);
        }
        const text = await readText(response, maxBodyBytes, signal);
        const body =
          response.status === 204 ? null : parseJson(text, response.status);
        const etag = response.headers.get('etag');
        if (etag !== null && etag !== '') {
          state.cache.delete(key);
          state.cache.set(key, { etag, body });
          while (state.cache.size > cacheEntries) {
            const oldest = state.cache.keys().next().value;
            if (oldest === undefined) break;
            state.cache.delete(oldest);
          }
        }
        return body;
      },
    );
  }

  return {
    async get(path, parse, options) {
      assertNotPaused();
      const key = options?.cacheKey ?? path;
      // Never shared: this client's abort must not fail another caller's
      // read, nor may its deadline wait on one it did not start.
      if (deps.signal !== undefined) return parse(await fetchBody(path, key));
      let pending = state.inFlight.get(key);
      if (pending === undefined) {
        pending = fetchBody(path, key).finally(() => {
          state.inFlight.delete(key);
        });
        state.inFlight.set(key, pending);
      }
      return parse(await pending);
    },

    async send(method, path, body, parse) {
      assertNotPaused();
      const answer = await exchange(
        method,
        path,
        { body },
        async (response, signal): Promise<unknown> => {
          if (response.status < 200 || response.status >= 300) {
            return fail(response, 'write', signal);
          }
          if (response.status === 204) return null;
          const text = await readText(response, maxBodyBytes, signal);
          return text === '' ? null : parseJson(text, response.status);
        },
      );
      return parse(answer);
    },
  };
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

export interface OpenGitHubUserClientDeps {
  /** REG-3020: the user's token for a new decision, with its generation. */
  readonly requireAccess: (userId: number) => Promise<{
    readonly accessToken: string;
    readonly githubAccountId: string;
    readonly generation: number;
  }>;
  /** REG-3020: generation-fenced NEEDS_REAUTH on credential evidence. */
  readonly markNeedsReauth: (
    userId: number,
    generation: number,
    reason: 'github-401',
  ) => Promise<void>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly apiBase?: string;
}

export interface OpenedGitHubUserClient {
  readonly client: GitHubUserClient;
  /** The GitHub account the token belongs to. */
  readonly githubAccountId: string;
  /**
   * The credential the token is (account and generation): a reconnection
   * gets a new one, so state kept for one never answers the next.
   */
  readonly credentialKey: string;
}

async function defaultOpenDeps(): Promise<OpenGitHubUserClientDeps> {
  // Loaded lazily: the connection service pulls in Prisma and Better Auth.
  const connection = await import('./cloud-connection');
  return {
    requireAccess: connection.requireGitHubCloudAccess,
    markNeedsReauth: connection.markGitHubCloudNeedsReauth,
  };
}

/**
 * A client for the user's own GitHub token, resolved through the cloud
 * connection (REG-3020): a disconnected or reauth-pending connection throws
 * its `GitHubCloudConnectionError` here. A 401 from GitHub then marks the
 * connection NEEDS_REAUTH for this token's generation only.
 */
export async function openGitHubUserClient(
  userId: number,
  overrides?: OpenGitHubUserClientDeps,
  signal?: AbortSignal,
): Promise<OpenedGitHubUserClient> {
  const deps = overrides ?? (await defaultOpenDeps());
  if (signal?.aborted === true) throw networkError();
  const pending = deps.requireAccess(userId);
  // A shared token refresh is not cancelled: the caller stops waiting at its
  // deadline and `untilAborted` still observes the refresh's late rejection.
  const access = await (signal === undefined
    ? pending
    : untilAborted(pending, signal));
  const credentialKey = `${access.githubAccountId}:${access.generation}`;
  const client = createGitHubUserClient(userId, access.accessToken, {
    fetch: deps.fetch ?? fetch,
    now: deps.now ?? Date.now,
    ...(deps.apiBase === undefined ? {} : { apiBase: deps.apiBase }),
    credentialKey,
    ...(signal === undefined ? {} : { signal }),
    onUnauthorized: () => {
      void deps
        .markNeedsReauth(userId, access.generation, 'github-401')
        .catch((): undefined => undefined);
    },
  });
  return { client, githubAccountId: access.githubAccountId, credentialKey };
}
