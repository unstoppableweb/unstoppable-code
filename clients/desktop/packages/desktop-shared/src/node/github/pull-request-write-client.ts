import { createHash } from 'node:crypto';
import { GitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { GitHubPullRequestOctokit } from './pull-request-client';

/** The pull request writes the daemon serves (CAN-4109, CAN-9912). */
export type GitHubPullRequestWriteOperation =
  | 'core.pullRequest.create'
  | 'core.pullRequest.update'
  | 'core.pullRequest.merge'
  | 'core.pullRequest.close'
  | 'core.pullRequest.reopen'
  | 'core.pullRequest.labels.replace'
  | 'core.pullRequest.reviewers.request';

/** One request the write client sends; the host adds the credential. */
export interface GitHubWriteRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'PUT';
  /** The path below the API root, its parameters already encoded. */
  readonly path: string;
  readonly body?: Readonly<Record<string, unknown>>;
}

export interface GitHubWriteResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly data: unknown;
}

type Route =
  | 'repos.get'
  | 'repos.getBranch'
  | 'pulls.get'
  | 'pulls.merge'
  | 'pulls.create'
  | 'pulls.update'
  | 'pulls.list'
  | 'pulls.requestReviewers'
  | 'issues.setLabels'
  | 'graphql.mergeQueueState';

/** Each write's calls, and nothing else. */
const ROUTES: Readonly<
  Record<GitHubPullRequestWriteOperation, ReadonlySet<Route>>
> = {
  'core.pullRequest.create': new Set([
    'repos.getBranch',
    'pulls.create',
    'pulls.list',
  ]),
  'core.pullRequest.update': new Set(['pulls.update']),
  'core.pullRequest.merge': new Set([
    'repos.get',
    'pulls.get',
    'pulls.merge',
    'graphql.mergeQueueState',
  ]),
  'core.pullRequest.close': new Set(['pulls.get', 'pulls.update']),
  'core.pullRequest.reopen': new Set(['pulls.get', 'pulls.update']),
  'core.pullRequest.labels.replace': new Set(['pulls.get', 'issues.setLabels']),
  'core.pullRequest.reviewers.request': new Set([
    'pulls.get',
    'pulls.requestReviewers',
  ]),
};

/**
 * sha256 of the merge policy's merge queue state query, the only GraphQL
 * document a write may send (G1). Any other text, the enqueue mutation
 * included, is refused.
 */
export const MERGE_QUEUE_STATE_QUERY_SHA256 =
  'a68b634ed7c167e100fe4cfbfecbf382c7f9690346095999d5b340e8972ef3ab';

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const MERGE_METHODS = new Set(['merge', 'squash', 'rebase']);

function refused(message: string): GitHubBrokerError {
  return new GitHubBrokerError('permission_denied', message);
}

function owner(value: unknown): string {
  if (typeof value !== 'string' || !OWNER.test(value))
    throw refused('The daemon does not send this GitHub owner.');
  return value;
}

function repo(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !REPO.test(value) ||
    value === '.' ||
    value === '..'
  )
    throw refused('The daemon does not send this GitHub repository.');
  return value;
}

function pullNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw refused('The daemon does not send this pull request number.');
  return value;
}

/** Whether `value` holds a space, a control character or DEL. */
function hasControlOrSpace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * One path segment as GitHub's own client encodes it: `encodeURIComponent`,
 * then `!`, `'`, `(`, `)` and `*` as well, so every segment the broker's route
 * list checks is unreserved characters or percent-encoded octets.
 */
function pathSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * A branch name Git and GitHub accept, without anything that could leave its
 * one path segment: no `..`, no component that starts with `.`, no backslash,
 * no `%` (so nothing arrives pre-encoded), no control characters, no empty
 * component.
 */
function branch(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 255 ||
    value.includes('..') ||
    /(^|\/)\./.test(value) ||
    value.includes('//') ||
    value.includes('@{') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    hasControlOrSpace(value) ||
    /[~^:?*[\\%]/.test(value)
  )
    throw refused('The daemon does not send this branch name.');
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string')
    throw refused(`The daemon does not send this ${what}.`);
  return value;
}

function malformed(route: string): GitHubBrokerError {
  return new GitHubBrokerError(
    'invalid_response',
    `GitHub answered ${route} with an unexpected body.`,
  );
}

function optionalBoolean(
  record: Record<string, unknown>,
  name: string,
): { readonly [key: string]: boolean } {
  const value = record[name];
  return typeof value === 'boolean' ? { [name]: value } : {};
}

function optionalText(
  record: Record<string, unknown>,
  name: string,
): string | null | undefined {
  const value = record[name];
  return typeof value === 'string' || value === null ? value : undefined;
}

/** A pull request's number and page, as create and list answer with it. */
function locator(
  value: unknown,
  route: string,
): { number: number; html_url: string } {
  if (
    !isRecord(value) ||
    typeof value.number !== 'number' ||
    typeof value.html_url !== 'string'
  )
    throw malformed(route);
  return { number: value.number, html_url: value.html_url };
}

/** Octokit's RequestError shape, which the shared writer's checks read. */
class GitHubWriteResponseError extends Error {
  readonly status: number;
  readonly response: GitHubWriteResponse;

  constructor(response: GitHubWriteResponse) {
    const data = response.data;
    super(
      typeof data === 'object' &&
        data !== null &&
        'message' in data &&
        typeof data.message === 'string'
        ? data.message
        : `GitHub responded with ${response.status}.`,
    );
    this.name = 'HttpError';
    this.status = response.status;
    this.response = response;
  }
}

/**
 * The daemon's GitHub client for the pull request writes (CAN-4109, G2): each
 * of the shared writer's calls is one fixed method and path, allowed only for
 * the operations that make it. Owner, repository, number and branch are
 * checked and encoded before anything is sent; nothing else is constructible.
 */
export function createGitHubPullRequestWriteClient(options: {
  readonly operation: GitHubPullRequestWriteOperation;
  readonly send: (request: GitHubWriteRequest) => Promise<GitHubWriteResponse>;
}): GitHubPullRequestOctokit {
  const allowed = ROUTES[options.operation];
  const admit = (route: Route): void => {
    if (!allowed.has(route))
      throw refused(
        `The daemon does not send ${route} for ${options.operation}.`,
      );
  };
  // Any status of 300 or more is refused, a redirect included: nothing is
  // followed, and each route reads only the members its caller uses.
  const call = async <T>(
    request: GitHubWriteRequest,
    read: (data: unknown) => T,
  ): Promise<{
    status: number;
    headers: GitHubWriteResponse['headers'];
    data: T;
  }> => {
    const response = await options.send(request);
    if (response.status >= 300) throw new GitHubWriteResponseError(response);
    return {
      status: response.status,
      headers: response.headers,
      data: read(response.data),
    };
  };
  const repoPath = (params: { owner: unknown; repo: unknown }): string =>
    `/repos/${pathSegment(owner(params.owner))}/${pathSegment(repo(params.repo))}`;

  return {
    repos: {
      get: async (params) => {
        admit('repos.get');
        return call({ method: 'GET', path: repoPath(params) }, (data) => {
          if (!isRecord(data)) throw malformed('repos.get');
          return {
            ...optionalBoolean(data, 'allow_merge_commit'),
            ...optionalBoolean(data, 'allow_squash_merge'),
            ...optionalBoolean(data, 'allow_rebase_merge'),
          };
        });
      },
      getBranch: async (params) => {
        admit('repos.getBranch');
        const path = `${repoPath(params)}/branches/${pathSegment(branch(params.branch))}`;
        return call({ method: 'GET', path }, (data) => {
          if (
            !isRecord(data) ||
            typeof data.name !== 'string' ||
            !isRecord(data.commit) ||
            typeof data.commit.sha !== 'string'
          )
            throw malformed('repos.getBranch');
          return { name: data.name, commit: { sha: data.commit.sha } };
        });
      },
    },
    pulls: {
      get: async (params) => {
        admit('pulls.get');
        const path = `${repoPath(params)}/pulls/${pullNumber(params.pull_number)}`;
        return call({ method: 'GET', path }, (data) => {
          if (
            !isRecord(data) ||
            typeof data.merged !== 'boolean' ||
            typeof data.state !== 'string' ||
            !isRecord(data.head) ||
            typeof data.head.sha !== 'string'
          )
            throw malformed('pulls.get');
          const mergeCommitSha = optionalText(data, 'merge_commit_sha');
          const mergeableState = optionalText(data, 'mergeable_state');
          return {
            merged: data.merged,
            state: data.state,
            head: { sha: data.head.sha },
            ...(mergeCommitSha === undefined
              ? {}
              : { merge_commit_sha: mergeCommitSha }),
            ...(mergeableState === undefined
              ? {}
              : { mergeable_state: mergeableState }),
          };
        });
      },
      merge: async (params) => {
        admit('pulls.merge');
        const path = `${repoPath(params)}/pulls/${pullNumber(params.pull_number)}/merge`;
        const sha = params.sha?.toLowerCase();
        if (
          params.merge_method === undefined ||
          !MERGE_METHODS.has(params.merge_method) ||
          sha === undefined ||
          !SHA.test(sha)
        )
          throw refused('The daemon merges only an exact head with a method.');
        return call(
          {
            method: 'PUT',
            path,
            body: { merge_method: params.merge_method, sha },
          },
          (data) => {
            if (!isRecord(data) || typeof data.merged !== 'boolean')
              throw malformed('pulls.merge');
            const message = optionalText(data, 'message');
            const sha = optionalText(data, 'sha');
            return {
              merged: data.merged,
              ...(message === undefined ? {} : { message }),
              ...(sha === undefined ? {} : { sha }),
            };
          },
        );
      },
      create: async (params) => {
        admit('pulls.create');
        const path = `${repoPath(params)}/pulls`;
        return call(
          {
            method: 'POST',
            path,
            body: {
              title: text(params.title, 'title'),
              body: text(params.body, 'body'),
              head: branch(params.head),
              base: branch(params.base),
              draft: params.draft === true,
            },
          },
          (data) => locator(data, 'pulls.create'),
        );
      },
      update: async (params) => {
        admit('pulls.update');
        const path = `${repoPath(params)}/pulls/${pullNumber(params.pull_number)}`;
        const op = options.operation;
        if (op === 'core.pullRequest.close') {
          if (params.state !== 'closed')
            throw refused('Close must send state: closed.');
          if (
            params.title !== undefined ||
            params.body !== undefined ||
            params.base !== undefined
          )
            throw refused('Close must not send title, body or base.');
        } else if (op === 'core.pullRequest.reopen') {
          if (params.state !== 'open')
            throw refused('Reopen must send state: open.');
          if (
            params.title !== undefined ||
            params.body !== undefined ||
            params.base !== undefined
          )
            throw refused('Reopen must not send title, body or base.');
        } else {
          if (params.state !== undefined)
            throw refused('The daemon does not send state in a PR update.');
        }
        return call(
          {
            method: 'PATCH',
            path,
            body: {
              ...(params.title === undefined
                ? {}
                : { title: text(params.title, 'title') }),
              ...(params.body === undefined
                ? {}
                : { body: text(params.body, 'body') }),
              ...(params.base === undefined
                ? {}
                : { base: branch(params.base) }),
              ...(params.state === undefined ? {} : { state: params.state }),
            },
          },
          (data) => {
            if (!isRecord(data) || typeof data.html_url !== 'string')
              throw malformed('pulls.update');
            return { html_url: data.html_url };
          },
        );
      },
      list: async (params) => {
        admit('pulls.list');
        const separator = params.head.indexOf(':');
        if (separator < 1 || params.state !== 'open' || params.per_page !== 1)
          throw refused(
            'The daemon lists only the open pull request of a head.',
          );
        const headOwner = owner(params.head.slice(0, separator));
        const headBranch = branch(params.head.slice(separator + 1));
        const query = new URLSearchParams({
          head: `${headOwner}:${headBranch}`,
          state: 'open',
          per_page: '1',
        });
        return call(
          {
            method: 'GET',
            path: `${repoPath(params)}/pulls?${query.toString()}`,
          },
          (data) => {
            if (!Array.isArray(data)) throw malformed('pulls.list');
            return data.map((item) => locator(item, 'pulls.list'));
          },
        );
      },
      requestReviewers: async (params) => {
        admit('pulls.requestReviewers');
        const path = `${repoPath(params)}/pulls/${pullNumber(params.pull_number)}/requested_reviewers`;
        const reviewers = params.reviewers;
        if (
          !Array.isArray(reviewers) ||
          reviewers.length > 15 ||
          reviewers.some(
            (r) => typeof r !== 'string' || r.length === 0 || r.length > 100,
          )
        )
          throw refused('The daemon does not send these reviewers.');
        return call(
          {
            method: 'POST',
            path,
            body: { reviewers },
          },
          (data) => locator(data, 'pulls.requestReviewers'),
        );
      },
    },
    issues: {
      setLabels: async (params) => {
        admit('issues.setLabels');
        const path = `${repoPath(params)}/issues/${pullNumber(params.issue_number)}/labels`;
        const labels = params.labels;
        if (
          !Array.isArray(labels) ||
          labels.some(
            (l) => typeof l !== 'string' || l.length === 0 || l.length > 512,
          )
        )
          throw refused('The daemon does not send these labels.');
        return call({ method: 'PUT', path, body: { labels } }, (data) => data);
      },
    },
    graphql: async (
      query: string,
      variables: Record<string, unknown>,
    ): Promise<unknown> => {
      if (
        createHash('sha256').update(query).digest('hex') !==
        MERGE_QUEUE_STATE_QUERY_SHA256
      )
        throw refused('The daemon does not send this GitHub GraphQL document.');
      admit('graphql.mergeQueueState');
      const response = await call(
        {
          method: 'POST',
          path: '/graphql',
          body: {
            query,
            variables: {
              owner: owner(variables.owner),
              repo: repo(variables.repo),
              number: pullNumber(variables.number),
            },
          },
        },
        (data) => data,
      );
      const body = response.data;
      if (
        !isRecord(body) ||
        body.data === undefined ||
        body.data === null ||
        (Array.isArray(body.errors) && body.errors.length > 0)
      )
        throw new GitHubBrokerError(
          'invalid_response',
          'GitHub answered the merge queue query with errors.',
        );
      return body.data;
    },
  };
}
