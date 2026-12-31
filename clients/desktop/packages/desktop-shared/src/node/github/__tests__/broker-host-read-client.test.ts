// CAN-4109: broker-host types the shared reads' client as GitHubReadClient,
// which the daemon's GraphQL-only client implements. That holds only while
// every read uses its client for POST /graphql alone, so a read that reached
// for another client method or route fails here first.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isGitHubQueryDocument } from '@canopy/core-runtime/node/github/daemon-github-broker';
import {
  GITHUB_PULL_REQUEST_READ_DOCUMENTS,
  onGitHubPullRequestInvalidated,
} from '../github-pr-read-model';
import { GITHUB_MERGE_QUEUE_READ_DOCUMENT } from '../merge-queue-read-model';
import {
  GitHubRequestError,
  type GitHubMergePolicy,
} from '@canopy/core-runtime/node/github';
import type { GitHubClient } from '../pull-request-client';
import {
  mergePrForRemote,
  readGitHubPullRequestMergePolicy,
} from '../pull-request-merge';
import {
  createGitHubPullRequestWriteClient,
  type GitHubPullRequestWriteOperation,
  type GitHubWriteRequest,
  type GitHubWriteResponse,
} from '../pull-request-write-client';
import {
  closeGitHubPullRequest,
  createGitHubPullRequest,
  findOpenGitHubPullRequestForBranch,
  readGitHubBranchHead,
  reopenGitHubPullRequest,
  replaceGitHubPullRequestLabels,
  requestGitHubPullRequestReviewers,
  updateGitHubPullRequest,
} from '../pull-request-writes';

const READS = [
  'github-pr-read-model.ts',
  'pull-requests.ts',
  'merge-queue-read-model.ts',
];

function code(file: string): string {
  return readFileSync(join(__dirname, '..', file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

describe('the shared pull request reads use their client only for GraphQL (CAN-4109)', () => {
  it.each(READS)('%s calls nothing but request on its client', (file) => {
    const source = code(file);
    const uses = [...source.matchAll(/\boctokit\s*(\.\s*\w+|\[)/g)].map(
      ([, member]) => member?.replace(/\s/g, ''),
    );
    expect(new Set(uses)).toEqual(
      new Set(uses.length === 0 ? [] : ['.request']),
    );
  });

  it.each(READS)('%s sends every request to POST /graphql', (file) => {
    const source = code(file);
    const calls = [...source.matchAll(/\boctokit\.request\(\s*(\w+)\s*,/g)];
    for (const [, argument] of calls) expect(argument).toBe('route');
    const routes = [
      ...source.matchAll(/const route: string = '([^']*)';/g),
    ].map(([, route]) => route);
    expect(routes).toHaveLength(calls.length);
    expect(new Set(routes)).toEqual(
      new Set(calls.length === 0 ? [] : ['POST /graphql']),
    );
  });

  it('lists every query the pull request and merge queue reads define', () => {
    expect(
      new Set(code('github-pr-read-model.ts').match(/\b[A-Z_]+_QUERY\b/g)),
    ).toEqual(
      new Set([
        'PULL_REQUEST_STATUS_QUERY',
        'PULL_REQUEST_LIST_QUERY',
        'CHECK_CONTEXTS_PAGE_QUERY',
        'REVIEW_THREADS_PAGE_QUERY',
      ]),
    );
    expect(
      new Set(code('merge-queue-read-model.ts').match(/\b[A-Z_]+_QUERY\b/g)),
    ).toEqual(new Set(['MERGE_QUEUE_QUERY']));
    const listed = new Set([
      ...GITHUB_PULL_REQUEST_READ_DOCUMENTS.get,
      ...GITHUB_PULL_REQUEST_READ_DOCUMENTS.list,
    ]);
    expect(listed.size).toBe(4);
    expect(GITHUB_PULL_REQUEST_READ_DOCUMENTS.get[0]).not.toBe(
      GITHUB_PULL_REQUEST_READ_DOCUMENTS.list[0],
    );
    for (const document of [...listed, GITHUB_MERGE_QUEUE_READ_DOCUMENT])
      expect(isGitHubQueryDocument(document)).toBe(true);
  });

  it('covers the reads the daemon serves', () => {
    const calls = READS.flatMap((file) => [
      ...code(file).matchAll(/\boctokit\.request\(/g),
    ]);
    expect(calls).toHaveLength(4);
  });
});

// CAN-4109 golden: the daemon's GitHub client for the pull request writes.
// It drives the shared writer and merge through the client over a recording
// sender: each operation sends only its own fixed calls, only the merge queue
// state query passes as GraphQL (G1), and a crafted owner, repository, number
// or branch is refused before anything is sent (G2).
const remote = { owner: 'golden-org', repo: 'golden-repo' };
const ref = { ...remote, number: 41 };
const head = 'a'.repeat(40);
const repoPath = '/repos/golden-org/golden-repo';
const queueState = {
  data: {
    repository: {
      pullRequest: {
        id: 'PR_kwDO41',
        isMergeQueueEnabled: true,
        isInMergeQueue: false,
        mergeQueueEntry: null,
      },
    },
  },
};
const ENQUEUE_MUTATION = `
  mutation ($pullRequestId: ID!, $expectedHeadOid: GitObjectID) {
    enqueuePullRequest(
      input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }
    ) {
      mergeQueueEntry {
        position
        state
      }
    }
  }
`;

let sent: GitHubWriteRequest[];
let answers: { status: number; data: unknown }[];

function answer(status: number, data: unknown): void {
  answers.push({ status, data });
}

function clientFor(operation: GitHubPullRequestWriteOperation): GitHubClient {
  const octokit = createGitHubPullRequestWriteClient({
    operation,
    send: (request): Promise<GitHubWriteResponse> => {
      sent.push(request);
      const next = answers.shift();
      if (!next) throw new Error('No GitHub answer left');
      return Promise.resolve({ ...next, headers: {} });
    },
  });
  return { enqueue: (fn) => fn(octokit) };
}

function routes(): string[] {
  return sent.map((request) => `${request.method} ${request.path}`);
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('The call was expected to be refused');
    },
    (error: unknown) => error,
  );
}

beforeEach(() => {
  sent = [];
  answers = [];
});

describe('the merge queue state query (G1)', () => {
  it('sends the merge policy read for a merge: the repository and the state query', async () => {
    answer(200, { allow_merge_commit: true, allow_squash_merge: true });
    answer(200, queueState);
    await expect(
      readGitHubPullRequestMergePolicy(
        ref,
        clientFor('core.pullRequest.merge'),
      ),
    ).resolves.toMatchObject({ queueRequired: true });
    expect(routes()).toEqual([`GET ${repoPath}`, 'POST /graphql']);
    expect(sent[1]?.body).toMatchObject({
      variables: { owner: 'golden-org', repo: 'golden-repo', number: 41 },
    });
  });

  it.each([
    ['the enqueue mutation', ENQUEUE_MUTATION],
    ['a query that differs by one space', 'query { viewer { login } } '],
    [
      'a pull request read',
      'query { repository(owner: "o", name: "r") { id } }',
    ],
  ])('refuses %s before anything is sent', async (_name, document) => {
    const octokit = createGitHubPullRequestWriteClient({
      operation: 'core.pullRequest.merge',
      send: () => Promise.reject(new Error('Nothing may be sent')),
    });
    const error = await refusal(octokit.graphql(document, ref));
    expect(error).toMatchObject({ code: 'permission_denied' });
    expect(sent).toEqual([]);
  });

  it('refuses the state query with any change to its text', async () => {
    // Read the exact document the merge policy sends, then alter it.
    answer(200, { allow_merge_commit: true });
    answer(200, queueState);
    await readGitHubPullRequestMergePolicy(
      ref,
      clientFor('core.pullRequest.merge'),
    );
    const document = String(sent[1]?.body?.query);
    sent = [];
    const octokit = createGitHubPullRequestWriteClient({
      operation: 'core.pullRequest.merge',
      send: () => Promise.reject(new Error('Nothing may be sent')),
    });
    for (const altered of [
      `${document} `,
      document.trim(),
      document.replace('position', 'position\n          id'),
    ])
      await expect(octokit.graphql(altered, ref)).rejects.toMatchObject({
        code: 'permission_denied',
      });
    expect(sent).toEqual([]);
  });

  it.each(['core.pullRequest.create', 'core.pullRequest.update'] as const)(
    'refuses the state query for %s',
    async (operation) => {
      answer(200, { allow_merge_commit: true });
      answer(200, queueState);
      await readGitHubPullRequestMergePolicy(
        ref,
        clientFor('core.pullRequest.merge'),
      );
      const document = String(sent[1]?.body?.query);
      sent = [];
      const error = await refusal(
        createGitHubPullRequestWriteClient({
          operation,
          send: () => Promise.reject(new Error('Nothing may be sent')),
        }).graphql(document, ref),
      );
      expect(error).toMatchObject({ code: 'permission_denied' });
    },
  );

  it.each([
    ['a body with errors', { data: null, errors: [{ message: 'x' }] }],
    ['a body without data', { errors: [] }],
    ['a body that is not an object', '<html>'],
  ] as const)(
    'answers the state query with %s as an invalid response',
    async (_name, body) => {
      answer(200, { allow_merge_commit: true });
      answer(200, queueState);
      await readGitHubPullRequestMergePolicy(
        ref,
        clientFor('core.pullRequest.merge'),
      );
      const document = String(sent[1]?.body?.query);
      const octokit = createGitHubPullRequestWriteClient({
        operation: 'core.pullRequest.merge',
        send: () => Promise.resolve({ status: 200, headers: {}, data: body }),
      });
      await expect(octokit.graphql(document, ref)).rejects.toMatchObject({
        code: 'invalid_response',
      });
    },
  );

  it('never reaches the enqueue mutation with allowEnqueue false', async () => {
    const policy: GitHubMergePolicy = {
      allowedStrategies: ['merge', 'squash', 'rebase'],
      preferredStrategy: 'merge',
      queueRequired: false,
    };
    answer(405, { message: 'Changes must be made through the merge queue' });
    const error = await refusal(
      mergePrForRemote(
        remote,
        41,
        head,
        { allowEnqueue: false, policy },
        clientFor('core.pullRequest.merge'),
      ),
    );
    expect(error).toBeInstanceOf(GitHubRequestError);
    expect(error).toMatchObject({ code: 'merge_queue_required' });
    expect(routes()).toEqual([`PUT ${repoPath}/pulls/41/merge`]);

    sent = [];
    await expect(
      mergePrForRemote(
        remote,
        41,
        head,
        {
          allowEnqueue: false,
          policy: { ...policy, queueRequired: true },
        },
        clientFor('core.pullRequest.merge'),
      ),
    ).rejects.toMatchObject({ code: 'merge_queue_required' });
    expect(sent).toEqual([]);
  });
});

describe('the fixed calls of each write (G2)', () => {
  it('merges the exact head with one PUT and confirms it with one GET', async () => {
    answer(200, { merged: true, sha: 'c'.repeat(40) });
    answer(200, { merged: true, state: 'closed', head: { sha: head } });
    await expect(
      mergePrForRemote(
        remote,
        41,
        head,
        {
          allowEnqueue: false,
          strategy: 'squash',
          policy: {
            allowedStrategies: ['merge', 'squash', 'rebase'],
            preferredStrategy: 'merge',
            queueRequired: false,
          },
        },
        clientFor('core.pullRequest.merge'),
      ),
    ).resolves.toMatchObject({ outcome: 'merged', newlyMerged: true });
    expect(sent).toEqual([
      {
        method: 'PUT',
        path: `${repoPath}/pulls/41/merge`,
        body: { merge_method: 'squash', sha: head },
      },
      { method: 'GET', path: `${repoPath}/pulls/41` },
    ]);
  });

  it('merges the exact head given in uppercase, sending it lowercased', async () => {
    answer(200, { merged: true, sha: 'c'.repeat(40) });
    answer(200, { merged: true, state: 'closed', head: { sha: head } });
    await mergePrForRemote(
      remote,
      41,
      head.toUpperCase(),
      {
        allowEnqueue: false,
        strategy: 'merge',
        policy: {
          allowedStrategies: ['merge', 'squash', 'rebase'],
          preferredStrategy: 'merge',
          queueRequired: false,
        },
      },
      clientFor('core.pullRequest.merge'),
    ).catch(() => undefined);
    expect(sent[0]).toEqual({
      method: 'PUT',
      path: `${repoPath}/pulls/41/merge`,
      body: { merge_method: 'merge', sha: head },
    });
  });

  it('creates with the branch read, the create and the open pull request lookup', async () => {
    const client = clientFor('core.pullRequest.create');
    answer(200, { name: 'feature/x', commit: { sha: head } });
    await expect(
      readGitHubBranchHead(remote, 'feature/x', client),
    ).resolves.toBe(head);
    answer(201, { number: 41, html_url: 'https://github.com/x/y/pull/41' });
    await createGitHubPullRequest(
      remote,
      {
        title: 'T',
        body: 'B',
        head: 'feature/x',
        base: 'develop',
        draft: true,
      },
      client,
    );
    answer(200, [{ number: 41, html_url: 'https://github.com/x/y/pull/41' }]);
    await expect(
      findOpenGitHubPullRequestForBranch(remote, 'feature/x', client),
    ).resolves.toEqual({ number: 41, url: 'https://github.com/x/y/pull/41' });
    expect(sent).toEqual([
      { method: 'GET', path: `${repoPath}/branches/feature%2Fx` },
      {
        method: 'POST',
        path: `${repoPath}/pulls`,
        body: {
          title: 'T',
          body: 'B',
          head: 'feature/x',
          base: 'develop',
          draft: true,
        },
      },
      {
        method: 'GET',
        path: `${repoPath}/pulls?head=golden-org%3Afeature%2Fx&state=open&per_page=1`,
      },
    ]);
  });

  it.each([301, 302, 307, 308])(
    'answers a %p for the branch, a renamed branch, as no head and sends nothing after it',
    async (status) => {
      answer(status, { message: 'Moved Permanently' });
      await expect(
        readGitHubBranchHead(
          remote,
          'feature/x',
          clientFor('core.pullRequest.create'),
        ),
      ).resolves.toBeNull();
      expect(sent).toHaveLength(1);
    },
  );

  it("answers GitHub's missing branch as no head", async () => {
    answer(404, { message: 'Branch not found' });
    await expect(
      readGitHubBranchHead(
        remote,
        'gone',
        clientFor('core.pullRequest.create'),
      ),
    ).resolves.toBeNull();
  });

  it('updates with one PATCH of the given members', async () => {
    answer(200, { html_url: 'https://github.com/x/y/pull/41' });
    await updateGitHubPullRequest(
      ref,
      { base: 'release/2' },
      clientFor('core.pullRequest.update'),
    );
    expect(sent).toEqual([
      {
        method: 'PATCH',
        path: `${repoPath}/pulls/41`,
        body: { base: 'release/2' },
      },
    ]);
  });

  it.each([
    [
      'core.pullRequest.update',
      'a merge',
      (c: GitHubClient): Promise<unknown> =>
        c.enqueue((o) =>
          o.pulls.merge({
            ...ref,
            pull_number: 41,
            merge_method: 'merge',
            sha: head,
          }),
        ),
    ],
    [
      'core.pullRequest.merge',
      'a create',
      (c: GitHubClient): Promise<unknown> =>
        createGitHubPullRequest(
          remote,
          { title: 'T', body: '', head: 'h', base: 'b', draft: false },
          c,
        ),
    ],
    [
      'core.pullRequest.create',
      'an update',
      (c: GitHubClient): Promise<unknown> =>
        updateGitHubPullRequest(ref, { title: 'T' }, c),
    ],
    [
      'core.pullRequest.update',
      'a repository read',
      (c: GitHubClient): Promise<unknown> =>
        c.enqueue((o) => o.repos.get(remote)),
    ],
  ] as const)('refuses %s sending %s', async (operation, _what, run) => {
    const error = await refusal(run(clientFor(operation)));
    expect(error).toMatchObject({ code: 'permission_denied' });
    expect(sent).toEqual([]);
  });

  it.each([
    ['an owner with ../', { owner: '../golden-org' }],
    ['an owner with an encoded slash', { owner: 'golden%2Forg' }],
    ['a repository ..', { repo: '..' }],
    ['a repository with a slash', { repo: 'golden/repo' }],
    ['a repository with an encoded slash', { repo: 'golden%2Frepo' }],
  ])('refuses %s before any request', async (_name, override) => {
    const error = await refusal(
      readGitHubBranchHead(
        { ...remote, ...override },
        'main',
        clientFor('core.pullRequest.create'),
      ),
    );
    expect(error).toMatchObject({ code: 'permission_denied' });
    expect(sent).toEqual([]);
  });

  it.each([
    '../main',
    'feature/../main',
    'feature%2Fmain',
    'feature\\main',
    '/main',
    'main/',
    '',
    'main.lock',
    'a b',
  ])('refuses the branch %p before any request', async (name) => {
    const client = clientFor('core.pullRequest.create');
    await expect(
      readGitHubBranchHead(remote, name, client),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(
      findOpenGitHubPullRequestForBranch(remote, name, client),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(sent).toEqual([]);
  });

  it.each([
    [301, 'Moved Permanently'],
    [302, 'Found'],
    [307, 'Temporary Redirect'],
    [308, 'Permanent Redirect'],
  ])(
    'refuses a %p redirect with its status and sends nothing after it',
    async (status, message) => {
      // A renamed or transferred repository answers 301: the remote must be
      // re-pointed; the daemon never follows it with the credential.
      answer(status, {
        message,
        url: 'https://api.github.com/repositories/1/pulls/41',
      });
      const error = await refusal(
        updateGitHubPullRequest(
          ref,
          { title: 'T' },
          clientFor('core.pullRequest.update'),
        ),
      );
      expect(error).toMatchObject({ name: 'HttpError', status, message });
      expect(sent).toHaveLength(1);
    },
  );

  it.each([
    ['a branch without a commit', 'core.pullRequest.create', { name: 'x' }],
    [
      'a created pull request without a number',
      'core.pullRequest.create',
      { html_url: 'u' },
    ],
    ['an update without a page', 'core.pullRequest.update', {}],
    ['a list that is not a list', 'core.pullRequest.create', { number: 1 }],
  ] as const)(
    'refuses %s as an unexpected body',
    async (name, operation, data) => {
      answer(name.startsWith('a created') ? 201 : 200, data);
      const client = clientFor(operation);
      const run = name.startsWith('a branch')
        ? readGitHubBranchHead(remote, 'feature/x', client)
        : name.startsWith('a created')
          ? createGitHubPullRequest(
              remote,
              { title: 'T', body: '', head: 'h', base: 'b', draft: false },
              client,
            )
          : name.startsWith('an update')
            ? updateGitHubPullRequest(ref, { title: 'T' }, client)
            : findOpenGitHubPullRequestForBranch(remote, 'feature/x', client);
      await expect(run).rejects.toMatchObject({ code: 'invalid_response' });
    },
  );

  it.each([0, -1, 1.5, Number.NaN])(
    'refuses the pull request number %p before any request',
    async (number) => {
      const error = await refusal(
        updateGitHubPullRequest(
          { ...ref, number },
          { title: 'T' },
          clientFor('core.pullRequest.update'),
        ),
      );
      expect(error).toMatchObject({ code: 'permission_denied' });
      expect(sent).toEqual([]);
    },
  );
});

// CAN-4109: the merge policy and merge parity the desktop pinned before the
// writer moved, now driven through the shared writer over the daemon's client,
// including the transient-refusal retry timer. The writer's own refusals are
// pinned as it throws them; each caller maps them to its error codes.
describe('the shared merge over the write client (CAN-9259)', () => {
  const policy: GitHubMergePolicy = {
    allowedStrategies: ['merge', 'squash', 'rebase'],
    preferredStrategy: 'merge',
    queueRequired: false,
  };
  const mergeSha = 'c'.repeat(40);
  const prPath = `${repoPath}/pulls/41`;
  const openPull = (overrides: Record<string, unknown> = {}): unknown => ({
    state: 'open',
    merged: false,
    head: { sha: head },
    mergeable_state: 'clean',
    ...overrides,
  });
  const merge = (strategy?: 'merge' | 'squash' | 'rebase'): Promise<unknown> =>
    mergePrForRemote(
      remote,
      41,
      head,
      { allowEnqueue: false, policy, ...(strategy ? { strategy } : {}) },
      clientFor('core.pullRequest.merge'),
    );

  afterEach(() => {
    jest.useRealTimers();
  });

  it("reads the repository's merge methods and its base branch's merge queue", async () => {
    answer(200, {
      allow_merge_commit: false,
      allow_squash_merge: true,
      allow_rebase_merge: true,
    });
    answer(200, queueState);
    await expect(
      readGitHubPullRequestMergePolicy(
        ref,
        clientFor('core.pullRequest.merge'),
      ),
    ).resolves.toEqual({
      allowedStrategies: ['squash', 'rebase'],
      preferredStrategy: 'squash',
      queueRequired: true,
    });
  });

  it('treats an unreadable merge queue state as not required', async () => {
    answer(200, {
      allow_merge_commit: true,
      allow_squash_merge: true,
      allow_rebase_merge: true,
    });
    answer(502, { message: 'Server Error' });
    await expect(
      readGitHubPullRequestMergePolicy(
        ref,
        clientFor('core.pullRequest.merge'),
      ),
    ).resolves.toEqual(policy);
  });

  it('answers a merge conflict as not mergeable without a retry', async () => {
    answer(405, { message: 'Pull Request has merge conflicts' });
    await expect(merge()).rejects.toMatchObject({
      name: 'HttpError',
      status: 405,
      message: 'Pull Request has merge conflicts',
    });
    expect(routes()).toEqual([`PUT ${prPath}/merge`]);
  });

  it('stops retrying when the head changed after a transient refusal', async () => {
    answer(405, {
      message: 'Base branch was modified. Review and try the merge again.',
    });
    answer(200, openPull({ head: { sha: 'd'.repeat(40) } }));
    await expect(merge()).rejects.toThrow(
      'Cannot retry the pull request merge because the PR head commit changed.',
    );
    expect(routes()).toEqual([`PUT ${prPath}/merge`, `GET ${prPath}`]);
  });

  it('answers a dirty pull request as not mergeable after the check', async () => {
    answer(200, { merged: false, message: 'Pull Request is not mergeable' });
    answer(200, openPull({ mergeable_state: 'dirty' }));
    await expect(merge()).rejects.toThrow('Pull Request is not mergeable');
    expect(routes()).toEqual([`PUT ${prPath}/merge`, `GET ${prPath}`]);
  });

  it('reports a merge that landed meanwhile as merged but not newly', async () => {
    answer(409, { message: 'Conflict' });
    answer(
      200,
      openPull({ state: 'closed', merged: true, merge_commit_sha: mergeSha }),
    );
    await expect(merge()).resolves.toMatchObject({
      outcome: 'merged',
      newlyMerged: false,
      mergeMethod: 'merge',
      mergeCommitSha: mergeSha,
    });
  });

  it('retries a transient refusal after the first delay and then merges', async () => {
    jest.useFakeTimers();
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    answer(409, { message: 'Conflict' });
    answer(200, openPull());
    answer(200, { merged: true, sha: mergeSha });
    answer(200, openPull({ state: 'closed', merged: true }));
    const merged = merge('rebase');
    await jest.advanceTimersByTimeAsync(1_999);
    expect(routes()).toEqual([`PUT ${prPath}/merge`, `GET ${prPath}`]);
    await jest.advanceTimersByTimeAsync(1);
    await expect(merged).resolves.toMatchObject({
      outcome: 'merged',
      newlyMerged: true,
      mergeCommitSha: mergeSha,
    });
    expect(routes()).toEqual([
      `PUT ${prPath}/merge`,
      `GET ${prPath}`,
      `PUT ${prPath}/merge`,
      `GET ${prPath}`,
    ]);
    expect(sent[2]?.body).toEqual({ merge_method: 'rebase', sha: head });
    warn.mockRestore();
  });
});

describe('shared PR writers invalidate the cached read even when the response is lost (CAN-9912)', () => {
  const writerRef = { owner: 'canopy', repo: 'app', number: 77 };

  const lostResponseClient = (
    operation: GitHubPullRequestWriteOperation,
    applied: () => void,
  ): GitHubClient => ({
    async enqueue(fn) {
      await fn(
        createGitHubPullRequestWriteClient({
          operation,
          send: () => {
            applied();
            return Promise.reject(new Error('response lost after apply'));
          },
        }),
      );
      throw new Error('unreachable');
    },
  });

  it.each([
    [
      'updateGitHubPullRequest',
      'core.pullRequest.update' as const,
      (client: GitHubClient): Promise<unknown> =>
        updateGitHubPullRequest(writerRef, { title: 'Updated' }, client),
    ],
    [
      'closeGitHubPullRequest',
      'core.pullRequest.close' as const,
      (client: GitHubClient): Promise<unknown> =>
        closeGitHubPullRequest(writerRef, client),
    ],
    [
      'reopenGitHubPullRequest',
      'core.pullRequest.reopen' as const,
      (client: GitHubClient): Promise<unknown> =>
        reopenGitHubPullRequest(writerRef, client),
    ],
    [
      'replaceGitHubPullRequestLabels',
      'core.pullRequest.labels.replace' as const,
      (client: GitHubClient): Promise<unknown> =>
        replaceGitHubPullRequestLabels(writerRef, ['bug'], client),
    ],
    [
      'requestGitHubPullRequestReviewers',
      'core.pullRequest.reviewers.request' as const,
      (client: GitHubClient): Promise<unknown> =>
        requestGitHubPullRequestReviewers(writerRef, ['octocat'], client),
    ],
  ])(
    '%s invalidates the PR cache when the write applies but its response is lost',
    async (_name, operation, run) => {
      const invalidated: Array<{
        owner: string;
        repo: string;
        number: number;
      }> = [];
      const unsubscribe = onGitHubPullRequestInvalidated((ref) => {
        invalidated.push(ref);
      });
      let appliedCount = 0;
      try {
        await expect(
          run(
            lostResponseClient(operation, () => {
              appliedCount += 1;
            }),
          ),
        ).rejects.toThrow('response lost after apply');
        expect(appliedCount).toBe(1);
        expect(invalidated).toEqual([writerRef]);
      } finally {
        unsubscribe();
      }
    },
  );
});
