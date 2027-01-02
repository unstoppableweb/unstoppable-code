import {
  CORE_PULL_REQUEST_PICKER_LIST_LIMIT,
  CORE_PULL_REQUEST_PICKER_SEARCH_LIMIT,
  type CanopyQueryHandler,
  type CorePullRequestPickerResolveResult,
  type CorePullRequestPickerSummary,
} from '@canopy/protocol/canopy-core';
import {
  normalizePullRequestTitleQuery,
  PullRequestTitleQueryError,
  scopePullRequestTitleQuery,
} from '@canopy/protocol/pull-requests';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  GitHubBrokerError,
  GitHubGraphQlRateLimitError,
} from './broker/errors';
import {
  invalidPullRequestFilter,
  invalidPullRequestIdentifier,
  pullRequestRepositoryUnavailable,
  resolveRecordedGitHubRepository,
  type CorePullRequestHost,
} from './core-pull-request';
import type {
  DaemonGitHubReadBroker,
  GitHubReadOperation,
} from './daemon-github-broker';
import { gitHubFailure } from './github-errors';
import { isGraphQlRateLimited } from './pr-sweep';
import {
  parsePullRequestId,
  parseRepositoryId,
  sameGitHubRepository,
} from './pull-request-ids';
import type {
  GitHubPullRequestRef,
  GitHubRepositoryRef,
} from './request-handle';

const CACHE_TTL_MS = 60_000;
const CACHE_LIMIT = 100;
const READ_TIMEOUT_MS = 30_000;
const PICKER_LIST = 'core.pullRequest.picker.list' as const;

const SUMMARY_FIELDS = `
          number title url headRefName baseRefName isDraft updatedAt
          author { __typename login }
          headRepository { nameWithOwner }`;

const PICKER_LIST_QUERY = `
  query PrPickerList($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      pullRequests(states: [OPEN], first: ${CORE_PULL_REQUEST_PICKER_LIST_LIMIT}, orderBy: { field: UPDATED_AT, direction: DESC }) {
        nodes {${SUMMARY_FIELDS}
        }
      }
    }
  }
`;

const PICKER_SEARCH_QUERY = `
  query PrPickerSearch($q: String!) {
    search(type: ISSUE, first: ${CORE_PULL_REQUEST_PICKER_SEARCH_LIMIT}, query: $q) {
      nodes {
        __typename
        ... on PullRequest {${SUMMARY_FIELDS}
        }
      }
    }
  }
`;

export const PULL_REQUEST_PICKER_LIST_DOCUMENTS = Object.freeze([
  PICKER_LIST_QUERY,
  PICKER_SEARCH_QUERY,
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function summaryOf(
  value: unknown,
  repository: GitHubRepositoryRef,
  authorLogin: (author: Record<string, unknown>) => string,
): CorePullRequestPickerSummary | null {
  if (
    !isRecord(value) ||
    typeof value.number !== 'number' ||
    !Number.isSafeInteger(value.number) ||
    value.number <= 0 ||
    !isText(value.title) ||
    !isText(value.url) ||
    !isText(value.headRefName) ||
    !isText(value.baseRefName) ||
    typeof value.isDraft !== 'boolean'
  )
    return null;
  const headRepository =
    isRecord(value.headRepository) &&
    typeof value.headRepository.nameWithOwner === 'string'
      ? value.headRepository.nameWithOwner
      : null;
  return {
    number: value.number,
    title: value.title,
    headRefName: value.headRefName,
    baseRefName: value.baseRefName,
    url: value.url,
    authorLogin: isRecord(value.author) ? authorLogin(value.author) : '',
    isDraft: value.isDraft,
    isCrossRepo:
      headRepository?.toLowerCase() !==
      `${repository.owner}/${repository.repo}`.toLowerCase(),
    ...(typeof value.updatedAt === 'string'
      ? { updatedAt: value.updatedAt }
      : {}),
  };
}

const plainLogin = (author: Record<string, unknown>): string =>
  typeof author.login === 'string' ? author.login : '';

const restLogin = (author: Record<string, unknown>): string => {
  const login = plainLogin(author);
  return login !== '' && author.__typename === 'Bot' ? `${login}[bot]` : login;
};

function incomplete(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message,
    retry: { kind: 'same_request' },
  });
}

function errorsOf(body: Record<string, unknown>): unknown[] {
  if (body.errors === undefined) return [];
  return Array.isArray(body.errors) ? body.errors : [body.errors];
}

function isRowError(error: unknown): boolean {
  return (
    isRecord(error) &&
    Array.isArray(error.path) &&
    error.path[0] === 'repository' &&
    error.path[1] === 'pullRequests' &&
    error.path[2] === 'nodes' &&
    error.path.length > 4
  );
}

function listedSummaries(
  body: unknown,
  repository: GitHubRepositoryRef,
): CorePullRequestPickerSummary[] {
  const data = isRecord(body) && isRecord(body.data) ? body.data : null;
  if (data?.repository === null)
    throw new GitHubBrokerError(
      'not_found',
      'GitHub repository was not found.',
    );
  const connection = isRecord(data?.repository)
    ? data.repository.pullRequests
    : undefined;
  if (
    !isRecord(body) ||
    !isRecord(connection) ||
    !Array.isArray(connection.nodes) ||
    !errorsOf(body).every(isRowError)
  )
    throw incomplete('GitHub could not list the pull requests. Try again.');
  return connection.nodes.map((node: unknown) => {
    const summary = summaryOf(node, repository, restLogin);
    if (summary === null)
      throw incomplete('GitHub could not list the pull requests. Try again.');
    return summary;
  });
}

function foundSummaries(
  body: unknown,
  repository: GitHubRepositoryRef,
): CorePullRequestPickerSummary[] {
  const data = isRecord(body) && isRecord(body.data) ? body.data : null;
  if (
    !isRecord(body) ||
    errorsOf(body).length > 0 ||
    !isRecord(data?.search) ||
    !Array.isArray(data.search.nodes)
  )
    throw incomplete(
      'GitHub could not complete the pull request search. Try again.',
    );
  return data.search.nodes
    .flatMap((node: unknown): CorePullRequestPickerSummary[] => {
      const summary =
        isRecord(node) && node.__typename === 'PullRequest'
          ? summaryOf(node, repository, plainLogin)
          : null;
      return summary === null ? [] : [summary];
    })
    .slice(0, CORE_PULL_REQUEST_PICKER_SEARCH_LIMIT);
}

export interface PullRequestPickerReads {
  list(
    repository: GitHubRepositoryRef,
  ): Promise<readonly CorePullRequestPickerSummary[]>;
  search(
    repository: GitHubRepositoryRef,
    query: string,
  ): Promise<readonly CorePullRequestPickerSummary[]>;
  clear(): void;
}

export function createPullRequestPickerReads(options: {
  readonly broker: () => DaemonGitHubReadBroker;
  readonly dispatch: <T>(
    operation: GitHubReadOperation,
    read: (credential: string | null) => Promise<T>,
  ) => Promise<T>;
  readonly now?: () => number;
}): PullRequestPickerReads {
  type Rows = readonly CorePullRequestPickerSummary[];
  const now = options.now ?? Date.now;
  const cache = new Map<string, { rows: Rows; at: number }>();
  const pending = new Map<string, Promise<Rows>>();
  let servedAs: string | null = null;

  const graphQl = async (
    query: string,
    variables: Readonly<Record<string, unknown>>,
  ): Promise<unknown> => {
    const result = await options.broker().execute<unknown>(
      async (client) => {
        const response = await client.request('POST /graphql', {
          query,
          variables,
        });
        if (isGraphQlRateLimited(response.data))
          throw new GitHubGraphQlRateLimitError(response.headers);
        return response;
      },
      {
        priority: 'interactive',
        operation: 'read',
        idempotency: 'safe',
        timeoutMs: READ_TIMEOUT_MS,
        resource: 'graphql',
        caller: 'pr-picker',
      },
    );
    return result.data;
  };

  const remembered = (
    parts: readonly string[],
    fetchRows: () => Promise<Rows>,
  ): Promise<Rows> =>
    options.dispatch(PICKER_LIST, (credential) => {
      if (credential === null) return fetchRows();
      if (credential !== servedAs) {
        cache.clear();
        servedAs = credential;
      }
      const key = JSON.stringify([credential, ...parts]);
      const held = cache.get(key);
      if (held && now() - held.at < CACHE_TTL_MS)
        return Promise.resolve(held.rows);
      const running = pending.get(key);
      if (running) return running;
      const read = fetchRows()
        .then((rows) => {
          if (credential !== servedAs) return rows;
          cache.delete(key);
          cache.set(key, { rows, at: now() });
          if (cache.size > CACHE_LIMIT) {
            const [oldest] = cache.keys();
            if (oldest !== undefined) cache.delete(oldest);
          }
          return rows;
        })
        .finally(() => pending.delete(key));
      pending.set(key, read);
      return read;
    });

  const nameOf = ({ owner, repo }: GitHubRepositoryRef): string =>
    `${owner}/${repo}`.toLowerCase();

  return {
    list: (repository) =>
      remembered(['list', nameOf(repository)], async () =>
        listedSummaries(
          await graphQl(PICKER_LIST_QUERY, {
            owner: repository.owner,
            name: repository.repo,
          }),
          repository,
        ),
      ),
    search: async (repository, query) => {
      const q = scopePullRequestTitleQuery(
        repository,
        normalizePullRequestTitleQuery(query),
      );
      return remembered(['search', q], async () =>
        foundSummaries(await graphQl(PICKER_SEARCH_QUERY, { q }), repository),
      );
    },
    clear: () => cache.clear(),
  };
}

const FAILURE_CODES = {
  notAuthenticated: 'core.pullRequest.notAuthenticated',
  noCredential: 'core.pullRequest.noCredential',
} as const;

export type CorePullRequestPickerHandlers = {
  [
    K in 'core.pullRequest.picker.list' | 'core.pullRequest.picker.resolve'
  ]: CanopyQueryHandler<K, CanopyHandlerContext>;
};

export function createCorePullRequestPickerHandlers(options: {
  readonly host: Pick<CorePullRequestHost, 'resolveRepository'>;
  readonly reads: PullRequestPickerReads;
  readonly readPullRequest: (
    ref: GitHubPullRequestRef,
    signal: AbortSignal,
  ) => Promise<CorePullRequestPickerResolveResult>;
}): CorePullRequestPickerHandlers {
  return {
    'core.pullRequest.picker.list': async ({ repositoryId, query }) => {
      const recorded = parseRepositoryId(repositoryId);
      if (!recorded) throw invalidPullRequestIdentifier();
      const github = await resolveRecordedGitHubRepository(
        options.host,
        recorded,
      );
      try {
        const rows =
          query === undefined
            ? await options.reads.list(github)
            : await options.reads.search(github, query);
        return { pullRequests: rows.map((row) => ({ ...row })) };
      } catch (error) {
        if (error instanceof PullRequestTitleQueryError)
          throw invalidPullRequestFilter(error.message, error);
        throw gitHubFailure(error, FAILURE_CODES);
      }
    },
    'core.pullRequest.picker.resolve': async (
      { pullRequestId },
      { signal },
    ) => {
      const identity = parsePullRequestId(pullRequestId);
      if (!identity) throw invalidPullRequestIdentifier();
      const github = await resolveRecordedGitHubRepository(
        options.host,
        identity.repository,
      );
      if (!sameGitHubRepository(github, identity.github))
        throw pullRequestRepositoryUnavailable();
      try {
        return await options.readPullRequest(
          { ...identity.github, number: identity.number },
          signal,
        );
      } catch (error) {
        throw gitHubFailure(error, {
          ...FAILURE_CODES,
          notFound: 'core.pullRequest.notFound',
        });
      }
    },
  };
}
