import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { GitHubCredentialAudience } from '../git/github-credential-lease';
import {
  createGitHubBroker,
  type GitHubBroker,
  type GitHubBrokerClientHooks,
  type GitHubBrokerRequestOptions,
  type GitHubBrokerResult,
  type GitHubRawResponse,
} from './broker/broker';
import {
  GitHubBrokerCredentialResetError,
  GitHubBrokerError,
} from './broker/errors';
import type { GitHubHeaders } from './broker/rate-limit';
import type { GitHubRateLimitResource } from './broker/quota';

/** The pull request reads the daemon's `github-api` lease may authorize. */
export type GitHubReadOperation = Extract<
  GitHubCredentialAudience['operation'],
  `core.pullRequest.${string}`
>;

export interface GitHubReadResponse {
  readonly status: number;
  readonly headers: GitHubHeaders;
  readonly data: unknown;
}

/** The daemon's GitHub client: GraphQL queries over `POST /graphql`, nothing else. */
export interface GitHubReadClient {
  request(
    route: string,
    parameters: {
      readonly query: string;
      readonly variables?: Readonly<Record<string, unknown>>;
    },
  ): Promise<GitHubReadResponse>;
}

export type DaemonGitHubReadBroker = GitHubBroker<GitHubReadClient>;

/**
 * The host's side of one GraphQL query: it leases the credential for
 * `audience`, sends `body` to GitHub with it and returns GitHub's response.
 * Core never sees the credential.
 */
export type GitHubReadTransport = (request: {
  readonly audience: GitHubCredentialAudience;
  readonly body: string;
  readonly signal: AbortSignal;
}) => Promise<Response>;

export interface DaemonGitHubBroker {
  /**
   * Runs one pull request read dispatch. Every GitHub request it starts is
   * authorized by its own `github-api` lease, whose audience names this
   * operation and a key for this dispatch.
   */
  dispatch<T>(
    operation: GitHubReadOperation,
    read: () => Promise<T>,
  ): Promise<T>;
  /** The broker for the dispatch the caller runs in; throws outside one. */
  current(): DaemonGitHubReadBroker;
  shutdown(): void;
}

const GRAPHQL_ROUTE = 'POST /graphql';

/**
 * True when every operation in a GraphQL document is a query. Strings and
 * comments are dropped first; a `mutation` or `subscription` keyword at the
 * document's top level, unbalanced braces or no selection refuses it.
 */
export function isGitHubQueryDocument(document: string): boolean {
  const source = document
    .replace(/"""[\s\S]*?"""/g, ' ')
    .replace(/"(?:[^"\\\n\r]|\\.)*"/g, ' ')
    .replace(/#[^\n\r]*/g, ' ');
  let depth = 0;
  let selections = 0;
  for (const token of source.match(/\$?[_A-Za-z][_0-9A-Za-z]*|[{}]/g) ?? []) {
    if (token === '{') {
      if (depth === 0) selections += 1;
      depth += 1;
    } else if (token === '}') {
      depth -= 1;
      if (depth < 0) return false;
    } else if (
      depth === 0 &&
      (token === 'mutation' || token === 'subscription')
    ) {
      return false;
    }
  }
  return depth === 0 && selections > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class GitHubReadResponseError extends Error {
  readonly status: number;
  readonly response: GitHubReadResponse;

  constructor(response: GitHubReadResponse) {
    const data = response.data;
    super(
      isRecord(data) && typeof data.message === 'string'
        ? data.message
        : `GitHub responded with ${response.status}.`,
    );
    this.name = 'GitHubReadResponseError';
    this.status = response.status;
    this.response = response;
  }
}

function headersOf(response: Response): GitHubHeaders {
  const headers: GitHubHeaders = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return headers;
}

function parsed(text: string): unknown {
  if (text === '') return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return text;
  }
}

/**
 * The daemon's GitHub broker for pull request reads (CAN-4109). It holds no
 * credential: every HTTP request goes through the host's transport with the
 * audience of the dispatch that started it. Only GraphQL query documents are
 * sent, and only inside a dispatch.
 */
/** The only GraphQL documents each read operation may send. */
export type GitHubReadDocuments = Readonly<
  Record<GitHubReadOperation, readonly string[]>
>;

export function createDaemonGitHubBroker(options: {
  readonly transport: GitHubReadTransport;
  readonly documents: GitHubReadDocuments;
  /** Spend summaries, which carry no credential. */
  readonly log: (message: string) => void;
}): DaemonGitHubBroker {
  const audiences = new WeakMap<
    object,
    { readonly operation: GitHubReadOperation; readonly key: string }
  >();
  // A dispatch's audience lives while the dispatch runs and while any read it
  // started is in flight: the read models share one in-flight read between
  // dispatches, so a cancelled starter must not revoke a joined caller's read.
  const running = new WeakSet<object>();
  const inFlight = new WeakMap<object, number>();
  const release = (lease: object): void => {
    if (!running.has(lease) && !inFlight.get(lease)) audiences.delete(lease);
  };
  const dispatches = new AsyncLocalStorage<object>();
  const outside = (): GitHubBrokerError =>
    new GitHubBrokerError(
      'not_authenticated',
      'The daemon reads GitHub only inside a pull request dispatch.',
    );
  const defaultLease = Object.freeze({});

  async function request(
    hooks: GitHubBrokerClientHooks,
    route: string,
    parameters: Parameters<GitHubReadClient['request']>[1],
  ): Promise<GitHubReadResponse> {
    if (route !== GRAPHQL_ROUTE || !isGitHubQueryDocument(parameters.query))
      throw new GitHubBrokerError(
        'permission_denied',
        'The daemon sends GitHub read queries only.',
      );
    const attempt = hooks.attempt();
    if (!attempt) throw outside();
    const audience = audiences.get(attempt.lease);
    if (!audience) throw outside();
    if (!options.documents[audience.operation].includes(parameters.query))
      throw new GitHubBrokerError(
        'permission_denied',
        `The daemon does not send this GitHub query for ${audience.operation}.`,
      );
    attempt.signal.throwIfAborted();
    if (!attempt.isCurrent())
      throw new GitHubBrokerCredentialResetError('credential_reset');
    const response = await options.transport({
      audience,
      body: JSON.stringify({
        query: parameters.query,
        variables: parameters.variables ?? {},
      }),
      signal: attempt.signal,
    });
    const read: GitHubReadResponse = {
      status: response.status,
      headers: headersOf(response),
      data: parsed(await response.text()),
    };
    hooks.observe(read.status, read.headers);
    if (read.status >= 300) throw new GitHubReadResponseError(read);
    return read;
  }

  const broker = createGitHubBroker<GitHubReadClient>({
    credentials: {
      defaultLease,
      verify: (lease) =>
        audiences.has(lease) ? Promise.resolve() : Promise.reject(outside()),
      scopeId: () => 'github-api',
      isDefault: (lease) => lease === defaultLease,
    },
    client: {
      create: (hooks): GitHubReadClient => ({
        request: (route, parameters) => request(hooks, route, parameters),
      }),
    },
    invalidateTokenCache: () => undefined,
    logMainProcessInfo: options.log,
  });

  function bound(lease: object): DaemonGitHubReadBroker {
    return {
      getCredentialGeneration: () => broker.getCredentialGeneration(),
      execute<T>(
        run: (
          client: GitHubReadClient,
          conditionalHeaders: Record<string, string>,
        ) => Promise<GitHubRawResponse<T>>,
        requestOptions: GitHubBrokerRequestOptions<T>,
      ): Promise<GitHubBrokerResult<T>> {
        if (!running.has(lease)) return Promise.reject(outside());
        inFlight.set(lease, (inFlight.get(lease) ?? 0) + 1);
        return broker
          .execute(run, { ...requestOptions, credential: lease })
          .finally(() => {
            inFlight.set(lease, (inFlight.get(lease) ?? 1) - 1);
            release(lease);
          });
      },
      subscribeRateLimits: (listener) => broker.subscribeRateLimits(listener),
      getQuotaDiagnostics: () => broker.getQuotaDiagnostics(),
      currentQuota: (resource?: GitHubRateLimitResource) =>
        broker.currentQuota(resource, lease),
      resetCredentials: () => broker.resetCredentials(),
      shutdown: () => broker.shutdown(),
    };
  }

  return {
    async dispatch(operation, read) {
      const lease = Object.freeze({});
      audiences.set(lease, Object.freeze({ operation, key: randomUUID() }));
      running.add(lease);
      try {
        return await dispatches.run(lease, read);
      } finally {
        running.delete(lease);
        release(lease);
      }
    },
    current() {
      const lease = dispatches.getStore();
      if (!lease || !running.has(lease)) throw outside();
      return bound(lease);
    },
    shutdown: () => broker.shutdown(),
  };
}
