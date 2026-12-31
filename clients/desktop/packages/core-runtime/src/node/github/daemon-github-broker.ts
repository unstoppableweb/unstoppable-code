import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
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
  GitHubGraphQlRateLimitError,
} from './broker/errors';
import type { GitHubHeaders } from './broker/rate-limit';
import type { GitHubRateLimitResource } from './broker/quota';
import {
  isGraphQlRateLimited,
  pullRequestSweepBranchCount,
  validatePullRequestSweepEnvelope,
} from './pr-sweep';

/** The pull request reads the daemon's `github-api` lease may authorize. */
export type GitHubReadOperation = Extract<
  GitHubCredentialAudience['operation'],
  `core.pullRequest.${string}`
>;

/** The pull request writes the daemon's `github-api-write` lease may authorize. */
export type GitHubWriteOperation = Extract<
  GitHubReadOperation,
  | 'core.pullRequest.create'
  | 'core.pullRequest.update'
  | 'core.pullRequest.merge'
  | 'core.pullRequest.close'
  | 'core.pullRequest.reopen'
  | 'core.pullRequest.labels.replace'
  | 'core.pullRequest.reviewers.request'
>;

const WRITE_OPERATIONS: ReadonlySet<string> = new Set<GitHubWriteOperation>([
  'core.pullRequest.create',
  'core.pullRequest.update',
  'core.pullRequest.merge',
  'core.pullRequest.close',
  'core.pullRequest.reopen',
  'core.pullRequest.labels.replace',
  'core.pullRequest.reviewers.request',
]);

export function isGitHubWriteOperation(
  operation: string,
): operation is GitHubWriteOperation {
  return WRITE_OPERATIONS.has(operation);
}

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

export interface GitHubSendRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT';
  readonly path: string;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly ifNoneMatch?: string;
}

/**
 * The daemon's GitHub client: the read queries, and inside a write dispatch
 * only that write's own calls (CAN-4109, E1). The caller maps a status of 300
 * or more; `send` returns every response GitHub gives.
 */
export interface GitHubDaemonClient extends GitHubReadClient {
  send(request: GitHubSendRequest): Promise<GitHubReadResponse>;
}

export type DaemonGitHubReadBroker = GitHubBroker<GitHubDaemonClient>;

/**
 * The host's side of one GraphQL query: it leases the credential for
 * `audience`, sends `body` to GitHub with it and returns GitHub's response.
 * Core never sees the credential.
 */
export type GitHubReadTransport = (request: {
  readonly audience: GitHubCredentialAudience;
  /** Process-local credential identity to recheck at delivery. */
  readonly githubCliScope?: string;
  /** Derived stored-PAT `pr-tracking` scope to recheck at delivery. */
  readonly credentialScope?: string;
  /** With `path`, a write's call; both absent for a GraphQL query. */
  readonly method?: GitHubSendRequest['method'];
  readonly path?: string;
  readonly body?: string;
  readonly ifNoneMatch?: string;
  readonly signal: AbortSignal;
  /**
   * The caller's check for this request: made right before it is sent, after
   * the credential is delivered. False sends nothing (`cancelled`).
   */
  readonly stands?: () => boolean;
}) => Promise<Response>;

export interface DaemonGitHubBroker {
  /**
   * Runs one pull request read dispatch. Every GitHub request it starts is
   * authorized by its own `github-api` lease, whose audience names this
   * operation and a key for this dispatch. `githubCliScope` identifies a
   * dispatch only the `gh` sign-in serves (CAN-9912): it runs on its own
   * broker, so its rate-limit pauses, quota and shared requests are never the
   * stored token's, as each credential's are apart in Electron main.
   */
  dispatch<T>(
    operation: GitHubReadOperation,
    read: () => Promise<T>,
    scope?: {
      readonly githubCliScope?: string;
      readonly credentialScope?: string;
    },
  ): Promise<T>;
  current(): DaemonGitHubReadBroker;
  resetCredentials(scope?: 'all' | 'stored'): void;
  shutdown(): void;
}

const GRAPHQL_ROUTE = 'POST /graphql';

/**
 * sha256 of the merge policy's merge queue state query: the only GraphQL
 * document a write sends (E1, G1). desktop-shared's write client checks the
 * same text; this is the core's own check of what reaches the transport.
 */
export const MERGE_QUEUE_STATE_QUERY_SHA256 =
  'a68b634ed7c167e100fe4cfbfecbf382c7f9690346095999d5b340e8972ef3ab';

const OWNER = '[A-Za-z0-9][A-Za-z0-9-]{0,38}';
const REPO = '[A-Za-z0-9._-]{1,100}';
const SEGMENT = '[A-Za-z0-9._~%-]+';
const QUERY_VALUE = '(?:[A-Za-z0-9._~-]|%[0-9a-fA-F]{2})+';
const NUMBER = '[1-9][0-9]*';
const COMMIT_SHA = '[0-9a-fA-F]{40}';
const REPOSITORY_PATH = `/repos/${OWNER}/${REPO}`;
const POLLER_POLL_OPERATION = 'core.pullRequest.poller.poll' as const;
const VALID_IF_NONE_MATCH = /^(?:W\/)?"[!#-~]{1,250}"$/;

export function isValidIfNoneMatch(value: string): boolean {
  return value.trim().length > 0 && VALID_IF_NONE_MATCH.test(value);
}

const POLLER_GET_ROUTES: readonly RegExp[] = [
  `${REPOSITORY_PATH}/pulls\\?head=${QUERY_VALUE}&state=(?:open|all)&per_page=1`,
  `${REPOSITORY_PATH}/pulls/${NUMBER}`,
  `${REPOSITORY_PATH}/commits/${COMMIT_SHA}/check-runs\\?per_page=100(?:&page=${NUMBER})?`,
  `${REPOSITORY_PATH}/(?:pulls/${NUMBER}/(?:reviews|comments)|issues/${NUMBER}/comments)\\?per_page=100&page=${NUMBER}`,
].map((p) => new RegExp(`^${p}$`));
const sendRoute = (
  method: GitHubSendRequest['method'],
  path: string,
): readonly [GitHubSendRequest['method'], RegExp] => [
  method,
  new RegExp(`^${path}$`),
];

/** Each write's calls, as the write client builds them, and nothing else. */
const SEND_ROUTES: Readonly<
  Record<
    GitHubWriteOperation,
    readonly (readonly [GitHubSendRequest['method'], RegExp])[]
  >
> = {
  'core.pullRequest.create': [
    sendRoute('GET', `${REPOSITORY_PATH}/branches/${SEGMENT}`),
    sendRoute('POST', `${REPOSITORY_PATH}/pulls`),
    sendRoute(
      'GET',
      `${REPOSITORY_PATH}/pulls\\?head=${SEGMENT}&state=open&per_page=1`,
    ),
  ],
  'core.pullRequest.update': [
    sendRoute('PATCH', `${REPOSITORY_PATH}/pulls/${NUMBER}`),
  ],
  'core.pullRequest.merge': [
    sendRoute('GET', REPOSITORY_PATH),
    sendRoute('GET', `${REPOSITORY_PATH}/pulls/${NUMBER}`),
    sendRoute('PUT', `${REPOSITORY_PATH}/pulls/${NUMBER}/merge`),
    sendRoute('POST', '/graphql'),
  ],
  'core.pullRequest.close': [
    sendRoute('GET', `${REPOSITORY_PATH}/pulls/${NUMBER}`),
    sendRoute('PATCH', `${REPOSITORY_PATH}/pulls/${NUMBER}`),
  ],
  'core.pullRequest.reopen': [
    sendRoute('GET', `${REPOSITORY_PATH}/pulls/${NUMBER}`),
    sendRoute('PATCH', `${REPOSITORY_PATH}/pulls/${NUMBER}`),
  ],
  'core.pullRequest.labels.replace': [
    sendRoute('GET', `${REPOSITORY_PATH}/pulls/${NUMBER}`),
    sendRoute('PUT', `${REPOSITORY_PATH}/issues/${NUMBER}/labels`),
  ],
  'core.pullRequest.reviewers.request': [
    sendRoute('GET', `${REPOSITORY_PATH}/pulls/${NUMBER}`),
    sendRoute('POST', `${REPOSITORY_PATH}/pulls/${NUMBER}/requested_reviewers`),
  ],
};

/**
 * Whether the path before any query names a `.` or `..` segment, literally,
 * percent-encoded, or once decoded with `/` or `\` inside it. A segment that
 * does not decode is refused too.
 */
function hasDotSegment(path: string): boolean {
  for (const segment of (path.split('?')[0] ?? '').split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (decoded.split(/[/\\]/).some((part) => part === '.' || part === '..'))
      return true;
  }
  return false;
}

function sendAllowed(
  operation: GitHubWriteOperation,
  request: GitHubSendRequest,
): boolean {
  if (request.ifNoneMatch !== undefined) return false;
  if (request.method === 'GET' && request.body !== undefined) return false;
  if (hasDotSegment(request.path)) return false;
  if (
    !SEND_ROUTES[operation].some(
      ([method, path]) => method === request.method && path.test(request.path),
    )
  )
    return false;
  if (request.path !== '/graphql') return true;
  const query = request.body?.query;
  return (
    typeof query === 'string' &&
    createHash('sha256').update(query).digest('hex') ===
      MERGE_QUEUE_STATE_QUERY_SHA256
  );
}

function pollerGetAllowed(request: GitHubSendRequest): boolean {
  return (
    request.method === 'GET' &&
    request.body === undefined &&
    (request.ifNoneMatch === undefined ||
      isValidIfNoneMatch(request.ifNoneMatch)) &&
    !hasDotSegment(request.path) &&
    POLLER_GET_ROUTES.some((pattern) => pattern.test(request.path))
  );
}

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

function parseStrictJson(text: string, status: number, obj: boolean): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new GitHubBrokerError('invalid_response', 'Malformed JSON.', {
      status,
    });
  }
  if (obj ? !isRecord(value) : typeof value !== 'object' || value === null)
    throw new GitHubBrokerError('invalid_response', 'Unexpected JSON.', {
      status,
    });
  return value;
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

export type DaemonGitHubCredentialVerifier = (scope: {
  readonly operation: GitHubReadOperation;
  readonly githubCliScope?: string;
  readonly credentialScope?: string;
}) => Promise<void>;

export function createDaemonGitHubBroker(options: {
  readonly transport: GitHubReadTransport;
  readonly documents: GitHubReadDocuments;
  readonly verifyCredential?: DaemonGitHubCredentialVerifier;
  readonly log: (message: string) => void;
}): DaemonGitHubBroker {
  const audiences = new WeakMap<
    object,
    {
      readonly operation: GitHubReadOperation;
      readonly key: string;
      readonly githubCliFallback?: true;
    }
  >();
  // A dispatch's audience lives while the dispatch runs and while any read it
  // started is in flight: the read models share one in-flight read between
  // dispatches, so a cancelled starter must not revoke a joined caller's read.
  const running = new WeakSet<object>();
  const inFlight = new WeakMap<object, number>();
  const cliScopes = new WeakMap<object, string>();
  const credentialScopes = new WeakMap<object, string>();
  const release = (lease: object): void => {
    if (!running.has(lease) && !inFlight.get(lease)) {
      audiences.delete(lease);
      cliScopes.delete(lease);
      credentialScopes.delete(lease);
    }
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
    const sweepBranches =
      audience.operation === POLLER_POLL_OPERATION
        ? pullRequestSweepBranchCount(parameters.query)
        : null;
    if (
      !options.documents[audience.operation].includes(parameters.query) &&
      sweepBranches === null
    )
      throw new GitHubBrokerError(
        'permission_denied',
        `The daemon does not send this GitHub query for ${audience.operation}.`,
      );
    attempt.signal.throwIfAborted();
    if (!attempt.isCurrent())
      throw new GitHubBrokerCredentialResetError('credential_reset');
    const response = await options.transport({
      audience,
      githubCliScope: cliScopes.get(attempt.lease),
      credentialScope: credentialScopes.get(attempt.lease),
      body: JSON.stringify({
        query: parameters.query,
        variables: parameters.variables ?? {},
      }),
      signal: attempt.signal,
      ...(attempt.stands ? { stands: attempt.stands } : {}),
    });
    const text = await response.text();
    const headers = headersOf(response);
    if (
      audience.operation === POLLER_POLL_OPERATION &&
      response.status === 200
    ) {
      hooks.observe(200, headers);
      const data = parseStrictJson(text, 200, true);
      if (isGraphQlRateLimited(data))
        throw new GitHubGraphQlRateLimitError(headers);
      if (sweepBranches !== null) {
        try {
          validatePullRequestSweepEnvelope(data, sweepBranches);
        } catch (cause) {
          throw new GitHubBrokerError('invalid_response', 'Malformed sweep.', {
            status: 200,
            cause,
          });
        }
      }
      return { status: 200, headers, data };
    }
    const read: GitHubReadResponse = {
      status: response.status,
      headers,
      data: parsed(text),
    };
    hooks.observe(read.status, read.headers);
    if (read.status >= 300) throw new GitHubReadResponseError(read);
    return read;
  }

  async function send(
    hooks: GitHubBrokerClientHooks,
    request: GitHubSendRequest,
  ): Promise<GitHubReadResponse> {
    const attempt = hooks.attempt();
    if (!attempt) throw outside();
    const audience = audiences.get(attempt.lease);
    if (!audience) throw outside();
    const isPollerRead = audience.operation === POLLER_POLL_OPERATION;
    const allowed = isPollerRead
      ? pollerGetAllowed(request) &&
        (!attempt.conditional ||
          request.ifNoneMatch === undefined ||
          request.ifNoneMatch === attempt.conditionalEtag)
      : isGitHubWriteOperation(audience.operation) &&
        sendAllowed(audience.operation, request);
    if (!allowed)
      throw new GitHubBrokerError(
        'permission_denied',
        `The daemon does not send this request for ${audience.operation}.`,
      );
    attempt.signal.throwIfAborted();
    if (!attempt.isCurrent())
      throw new GitHubBrokerCredentialResetError('credential_reset');
    const ifNoneMatch =
      isPollerRead && attempt.conditional
        ? attempt.conditionalEtag
        : request.ifNoneMatch;
    const response = await options.transport({
      audience,
      githubCliScope: cliScopes.get(attempt.lease),
      credentialScope: credentialScopes.get(attempt.lease),
      method: request.method,
      path: request.path,
      ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
      ...(request.body === undefined
        ? {}
        : { body: JSON.stringify(request.body) }),
      signal: attempt.signal,
      ...(attempt.stands ? { stands: attempt.stands } : {}),
    });
    const text = await response.text();
    const headers = headersOf(response);
    if (isPollerRead) {
      hooks.observe(response.status, headers);
      if (response.status === 304)
        return { status: 304, headers, data: undefined };
      if (response.status === 200) {
        for (const [k, v] of Object.entries(headers))
          if (
            k.toLowerCase() === 'etag' &&
            (typeof v !== 'string' || !isValidIfNoneMatch(v))
          )
            delete headers[k];
        return {
          status: 200,
          headers,
          data: parseStrictJson(text, 200, false),
        };
      }
      if (response.status >= 400)
        throw new GitHubReadResponseError({
          status: response.status,
          headers,
          data: parsed(text),
        });
      throw new GitHubBrokerError(
        'invalid_response',
        `Unexpected status ${response.status}.`,
        { status: response.status },
      );
    }
    const read: GitHubReadResponse = {
      status: response.status,
      headers,
      data: parsed(text),
    };
    hooks.observe(read.status, read.headers);
    return read;
  }

  // The scheduler pauses by resource. Give each gh credential its own
  // scheduler, quota ledger and in-flight requests, separate from the PAT.
  const brokerFor = (scope?: string): GitHubBroker<GitHubDaemonClient> =>
    createGitHubBroker<GitHubDaemonClient>({
      credentials: {
        defaultLease,
        verify: async (lease) => {
          const audience = audiences.get(lease);
          if (!audience || cliScopes.get(lease) !== scope) throw outside();
          const cred = credentialScopes.get(lease);
          await options.verifyCredential?.({
            operation: audience.operation,
            ...(scope !== undefined && { githubCliScope: scope }),
            ...(cred !== undefined && { credentialScope: cred }),
          });
        },
        scopeId: (lease) =>
          scope !== undefined
            ? 'github-cli'
            : credentialScopes.has(lease)
              ? `github-api:${credentialScopes.get(lease)}`
              : 'github-api',
        isDefault: (lease) => lease === defaultLease,
      },
      client: {
        create: (hooks): GitHubDaemonClient => ({
          request: (route, parameters) => request(hooks, route, parameters),
          send: (call) => send(hooks, call),
        }),
      },
      invalidateTokenCache: () => undefined,
      logMainProcessInfo: options.log,
    });
  const storedBroker = brokerFor();
  const cliBrokers = new Map<string, DaemonGitHubReadBroker>();
  let stopped = false;
  function resetCredentials(scope: 'all' | 'stored' = 'all'): void {
    storedBroker.resetCredentials();
    if (scope === 'all')
      for (const cli of cliBrokers.values()) cli.resetCredentials();
  }
  function shutdown(): void {
    stopped = true;
    storedBroker.shutdown();
    for (const broker of cliBrokers.values()) broker.shutdown();
    cliBrokers.clear();
  }

  function brokerForLease(lease: object): DaemonGitHubReadBroker {
    const scope = cliScopes.get(lease);
    if (scope === undefined || stopped) return storedBroker;
    const broker = cliBrokers.get(scope) ?? brokerFor(scope);
    cliBrokers.delete(scope);
    cliBrokers.set(scope, broker);
    // Retain pauses on switching back, but bound state across token rotations.
    if (cliBrokers.size > 8) {
      const oldest = cliBrokers.keys().next();
      if (!oldest.done) {
        cliBrokers.get(oldest.value)?.shutdown();
        cliBrokers.delete(oldest.value);
      }
    }
    return broker;
  }

  function bound(lease: object): DaemonGitHubReadBroker {
    const broker = brokerForLease(lease);
    return {
      getCredentialGeneration: () => broker.getCredentialGeneration(),
      execute<T>(
        run: (
          client: GitHubDaemonClient,
          conditionalHeaders: Record<string, string>,
        ) => Promise<GitHubRawResponse<T>>,
        requestOptions: GitHubBrokerRequestOptions<T>,
      ): Promise<GitHubBrokerResult<T>> {
        if (!running.has(lease)) return Promise.reject(outside());
        if (
          requestOptions.conditional === true &&
          audiences.get(lease)?.operation === POLLER_POLL_OPERATION &&
          !cliScopes.has(lease) &&
          !credentialScopes.has(lease)
        )
          return Promise.reject(
            new GitHubBrokerError('not_authenticated', 'Missing poller scope.'),
          );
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
      resetCredentials,
      shutdown,
    };
  }

  return {
    async dispatch(operation, read, scope) {
      const lease = Object.freeze({});
      if (scope?.githubCliScope !== undefined)
        cliScopes.set(lease, scope.githubCliScope);
      if (scope?.credentialScope)
        credentialScopes.set(lease, scope.credentialScope);
      audiences.set(
        lease,
        Object.freeze({
          operation,
          key: randomUUID(),
          ...(scope?.githubCliScope !== undefined && {
            githubCliFallback: true as const,
          }),
        }),
      );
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
    resetCredentials,
    shutdown,
  };
}
