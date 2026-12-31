import { generateKeyPairSync } from 'node:crypto';
import { webCorePullRequestReviewOperations } from '../../web-core/pull-request-reviews';
import { webCoreTestSession } from '../../web-core/__tests__/outcome';
import { publishReview, type PublishReviewInput } from '../review-publisher';

type Row = Record<string, unknown>;
const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([key, value]) =>
    typeof value === 'object' && value !== null && 'not' in value
      ? row[key] !== value.not
      : row[key] === value,
  );
const mockDb = {
  publications: new Array<Row>(),
  policies: new Array<Row>(),
  orgConnections: new Array<Row>(),
  userConnections: new Array<Row>(),
};
const mockTable = (name: keyof typeof mockDb) => ({
  findUnique: async ({ where }: { where: Row }) => {
    const key = where.requestedByUserId_idempotencyKeyHash ?? where;
    return mockDb[name].find((row) => matches(row, { ...key })) ?? null;
  },
  findMany: async ({ where }: { where: Row }) =>
    mockDb[name].filter((row) => matches(row, where)),
  create: async ({ data }: { data: Row }) => {
    const { requestedByUserId, idempotencyKeyHash } = data;
    const key = { requestedByUserId, idempotencyKeyHash };
    if (mockDb[name].some((row) => matches(row, key)))
      throw Object.assign(new Error('Unique constraint'), { code: 'P2002' });
    const row = { ...EMPTY, id: mockDb[name].length + 100, ...data };
    mockDb[name].push(row);
    return row;
  },
  update: async ({ where, data }: { where: Row; data: Row }) =>
    Object.assign(mockDb[name].find((row) => matches(row, where)) ?? {}, data),
  delete: async ({ where }: { where: Row }) => {
    mockDb[name] = mockDb[name].filter((row) => !matches(row, where));
  },
});
const EMPTY = { reviewId: null, event: null, dismissedAt: null, result: null };
jest.mock('@/lib/prisma', () => ({
  prisma: {
    get gitHubReviewPublication() {
      return mockTable('publications');
    },
    get gitHubReviewApprovalPolicy() {
      return mockTable('policies');
    },
    get organizationGitHubConnection() {
      return mockTable('orgConnections');
    },
    get gitHubUserConnection() {
      return mockTable('userConnections');
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
let mockMembers: Record<string, { orgId: number; isPersonal: boolean }>;
jest.mock('@/lib/teams/team-service', () => ({
  requireMembership: async (userId: number, organization: string) => {
    const member = mockMembers[`${userId}:${organization}`];
    if (!member) throw new Error('Organization not found');
    return { ...member, orgName: 'Org' };
  },
}));
const mockLogs: unknown[] = [];
jest.mock('@/lib/logger', () => {
  const log = (...line: unknown[]) => void mockLogs.push(line);
  const logger = { info: log, warn: log, error: log, debug: log };
  return { loggerFor: () => logger, logger };
});
let mockFlagOn = true;
jest.mock('@/lib/feature-flags/github-app-reviews', () => ({
  isGitHubAppReviewsEnabledFor: async () => mockFlagOn,
}));

const TOKEN = 'ghs_SECRET_installation_token_value';
const TEXT = 'Review body with a secret phrase: porcupine-lantern';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const ORG = '00000000-0000-4000-8000-0000000000aa';
const PERSONAL_ORG = '00000000-0000-4000-8000-0000000000bb';
const USER = 7;
const OTHER_USER = 8;
const ALICE = { id: 9001, permission: 'write' };
const WIDGETS = {
  id: 111,
  owner: { login: 'acme', id: 5000 },
  name: 'widgets',
  installation: 501,
};
const DOTFILES = {
  id: 222,
  owner: { login: 'alice', id: ALICE.id },
  name: 'dotfiles',
  installation: 601,
};
const SITE = {
  id: 333,
  owner: { login: 'alice-org', id: 7000 },
  name: 'site',
  installation: 602,
};
const connection = {
  userId: USER,
  status: 'ACTIVE',
  githubAccountId: String(ALICE.id),
  githubLogin: 'alice',
  verifiedGeneration: 3,
  targets: [
    { ...DOTFILES, accountType: 'USER' },
    { ...SITE, accountType: 'ORGANIZATION' },
  ].map(({ installation, owner, accountType }) => ({
    installationId: String(installation),
    accountId: String(owner.id),
    accountLogin: owner.login,
    accountType,
    status: 'ACTIVE',
    permissionsApproved: true,
    verificationGeneration: 3,
  })),
};

const freshHub = () => ({
  repositories: [WIDGETS, DOTFILES, SITE],
  pr: { state: 'open', merged: false, head: { sha: HEAD } },
  prStatus: 200,
  tokenStatus: 201,
  reviewStatuses: new Array<number>(),
  dismissalStatus: 200,
  access: ALICE,
  accessStatus: 200,
  threads: new Map<string, { pr?: number; mine?: boolean; login?: string }>(),
  calls: new Array<{ method: string; path: string; body: Row }>(),
});
let hub = freshHub();
const github: typeof fetch = async (url, init) => {
  const { pathname: path } = new URL(String(url));
  const method = init?.method ?? 'GET';
  const body: Row = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
  hub.calls.push({ method, path, body });
  const answer = (status: number, json: object = {}) =>
    Response.json(
      status < 300 ? json : { message: `stub-error-body ${TOKEN}` },
      { status },
    );
  if (path.endsWith('/access_tokens'))
    return answer(hub.tokenStatus, {
      token: TOKEN,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
  if (path === '/graphql') {
    if (String(body.query).includes('resolveReviewThread'))
      return answer(200, {
        data: { resolveReviewThread: { thread: { isResolved: true } } },
      });
    const { id } = { id: '', ...Object(body.variables) };
    const thread = hub.threads.get(id);
    const comment = {
      ...(thread?.mine !== undefined && { viewerDidAuthor: thread.mine }),
      author: { __typename: 'Bot', login: thread?.login ?? 'someone' },
    };
    const pullRequest = {
      number: thread?.pr ?? 1,
      repository: { nameWithOwner: 'acme/widgets' },
    };
    return answer(200, {
      data: { node: { pullRequest, comments: { nodes: [comment] } } },
    });
  }
  const [, , owner, name, , , ...leaf] = path.split('/');
  const repository = hub.repositories.find(
    (one) => one.owner.login === owner && one.name === name,
  );
  if (repository === undefined) return answer(404);
  const { installation, ...details } = repository;
  if (path.endsWith('/installation')) return answer(200, { id: installation });
  if (path.endsWith(`/${name}`))
    return answer(200, {
      ...details,
      full_name: `${owner}/${name}`,
      default_branch: 'main',
      html_url: `https://github.com/${owner}/${name}`,
      private: true,
    });
  if (path.endsWith('/permission'))
    return answer(hub.accessStatus, {
      permission: hub.access.permission,
      role_name: hub.access.permission,
      user: { id: hub.access.id, login: 'alice' },
    });
  if (path.endsWith('/dismissals')) return answer(hub.dismissalStatus);
  if (leaf.length === 0) return answer(hub.prStatus, hub.pr);
  if (path.endsWith('/reviews')) {
    const status = hub.reviewStatuses.shift() ?? 200;
    if (status === 0) throw new TypeError('fetch failed');
    const id = 1000 + hub.calls.length;
    return answer(status, { id, html_url: `https://github.com/review/${id}` });
  }
  return answer(201, { id: 1 });
};
const bodies = (ending: string) =>
  hub.calls.flatMap(({ method, path, body }) =>
    method !== 'GET' && path.endsWith(ending) ? [body] : [],
  );
const reviews = () => bodies('/pulls/1/reviews');
const accessLookups = () =>
  hub.calls.filter((call) => call.path.includes('/collaborators/'));

const deps = { flagEnabled: async () => true, sleep: async () => undefined };
let keys = 0;
const request = (over: Partial<PublishReviewInput> = {}) => ({
  actor: { userId: USER },
  runOwner: `org:${ORG}`,
  pr: { owner: 'acme', repo: 'widgets', number: 1 },
  reviewedHead: HEAD,
  reviewedUncommitted: false,
  payload: { body: TEXT, comments: [], replies: [] },
  approvalFacts: { verdict: 'pass', score: 9, complete: true },
  executionRef: 'exec-1',
  idempotencyKey: `key-${(keys += 1)}`,
  ...over,
});
const publish = (over?: Partial<PublishReviewInput>) =>
  publishReview(request(over), deps);
const personal = ({ owner, name }: typeof WIDGETS) => ({
  runOwner: 'personal',
  pr: { owner: owner.login, repo: name, number: 1 },
});

type Arrange = () => Partial<PublishReviewInput>;
const change = (target: object | undefined, values: object) => {
  Object.assign(target ?? {}, values);
  return {};
};
const onHub = (values: Partial<typeof hub>) => change(hub, values);
const policy = (values: object) => change(mockDb.policies[0], values);
const account = (values: object) => change(mockDb.userConnections[0], values);
const facts = (values: object) => ({
  approvalFacts: { verdict: 'pass', score: 9, complete: true, ...values },
});
const rows = (groups: Record<string, Record<string, Arrange>>) =>
  Object.entries(groups).flatMap(([reason, cases]) =>
    Object.entries(cases).map(([name, arrange]) => ({ name, arrange, reason })),
  );
const allowApprovals = () => {
  mockDb.policies = [
    { organizationId: 10, boundGitHubAccount: '501' },
    { userId: USER, boundGitHubAccount: connection.githubAccountId },
  ].map((owner) => ({
    enabled: true,
    minScore: 8,
    repoScope: 'ALL',
    repositories: [],
    ...owner,
  }));
};
const approvedBefore = (reviewedHead = OTHER_HEAD) => {
  mockDb.publications.push({
    ...EMPTY,
    id: 1,
    requestedByUserId: USER,
    idempotencyKeyHash: 'earlier',
    state: 'PUBLISHED',
    installationId: '501',
    repoId: '111',
    prNumber: 1,
    reviewId: '77',
    event: 'APPROVE',
    reviewedHead,
  });
};

beforeAll(() => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GITHUB_APP_ID = '12345';
  process.env.GITHUB_APP_SLUG = 'review-app';
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey
    .export({ type: 'pkcs1', format: 'pem' })
    .toString();
  global.fetch = github;
});
beforeEach(() => {
  hub = freshHub();
  mockDb.publications = [];
  mockDb.policies = [];
  mockDb.orgConnections = [
    { organizationId: 10, installationId: 501, status: 'ACTIVE' },
  ];
  mockDb.userConnections = [{ ...connection }];
  mockMembers = {
    [`${USER}:${ORG}`]: { orgId: 10, isPersonal: false },
    [`${USER}:${PERSONAL_ORG}`]: { orgId: 11, isPersonal: true },
  };
  mockLogs.length = 0;
});
afterEach(() => {
  const kept = JSON.stringify([mockLogs, mockDb.publications]);
  for (const secret of [TOKEN, 'porcupine-lantern', 'stub-error-body'])
    expect(kept).not.toContain(secret);
});

describe('whose GitHub App installation posts', () => {
  it.each(
    rows({
      no_org_connection: {
        'someone outside the organization': () => ({
          actor: { userId: OTHER_USER },
        }),
        'a personal organization': () => ({ runOwner: `org:${PERSONAL_ORG}` }),
        'an owner that is no organization': () => ({ runOwner: 'team:x' }),
        'a suspended connection': () =>
          change(mockDb.orgConnections[0], { status: 'SUSPENDED' }),
      },
      no_personal_connection: {
        'a person without a connection': () => {
          mockDb.userConnections = [];
          return personal(DOTFILES);
        },
      },
      repo_not_installed: {
        'a personal run on someone else’s repository': () => personal(WIDGETS),
        'a personal target verified before the last sign-in': () => ({
          ...account({ verifiedGeneration: 4 }),
          ...personal(DOTFILES),
        }),
        'an account that took over the owner’s name': () => ({
          ...onHub({
            repositories: [{ ...DOTFILES, owner: { login: 'alice', id: 42 } }],
          }),
          ...personal(DOTFILES),
        }),
        'a repository the app is not on': () => onHub({ repositories: [] }),
        'a pull request that is not there': () => onHub({ prStatus: 404 }),
      },
      app_permissions_missing: {
        'an app without write permission': () => {
          change(mockDb.orgConnections[0], { installationId: 777 });
          return onHub({
            tokenStatus: 403,
            repositories: [{ ...WIDGETS, installation: 777 }],
          });
        },
      },
    }),
  )('posts and stores nothing for $name', async ({ arrange, reason }) => {
    expect(await publish(arrange())).toEqual({ status: 'unavailable', reason });
    expect(mockDb.publications).toEqual([]);
    expect(reviews()).toEqual([]);
  });

  it('asks GitHub nothing while the flag is off for the person', async () => {
    const off = { ...deps, flagEnabled: async () => false };
    expect(await publishReview(request(), off)).toEqual({
      status: 'unavailable',
      reason: 'flag_off',
    });
    expect(hub.calls).toEqual([]);
  });
});

describe('approving', () => {
  beforeEach(allowApprovals);

  it.each<[string, string, Arrange]>([
    ['a passing review of the current head', 'the organization', () => ({})],
    [
      'an admin of the repository',
      'the organization',
      () => onHub({ access: { ...ALICE, permission: 'admin' } }),
    ],
    [
      'a selected repository, by its id after a rename',
      'the organization',
      () =>
        policy({
          repoScope: 'SELECTED',
          repositories: [{ id: '111', fullName: 'renamed/old' }],
        }),
    ],
    ['the person’s own repository', 'your', () => personal(DOTFILES)],
  ])('approves for %s', async (_, whose, arrange) => {
    approvedBefore();
    const body = `${TEXT}\n\n<!-- AI_REVIEW_DATA: {"a":1} -->`;
    const payload = { body, comments: [], replies: [] };
    expect(await publish({ payload, ...arrange() })).toMatchObject({
      status: 'published',
      approval: { state: 'approved', reason: 'approved', minScore: 8 },
    });
    expect(reviews()).toMatchObject([{ event: 'APPROVE', commit_id: HEAD }]);
    expect(reviews()[0]?.body).toMatch(
      new RegExp(
        `Approved under ${whose}.* policy \\(minimum score 8\\)\\.\n<!-- AI_REVIEW_DATA: \\{"a":1\\} -->$`,
      ),
    );
    expect(accessLookups()).toHaveLength(whose === 'your' ? 0 : 1);
    expect(bodies('/dismissals')).toEqual([]);
  });

  it.each(
    rows({
      policy_off: {
        'the policy is off': () => policy({ enabled: false }),
        'the policy was set for another installation': () =>
          policy({ boundGitHubAccount: '999' }),
      },
      repo_not_selected: {
        'the repository is not selected': () =>
          policy({
            repoScope: 'SELECTED',
            repositories: [{ id: '4', fullName: 'acme/widgets' }],
          }),
      },
      pr_not_open: {
        'the pull request is closed': () => change(hub.pr, { state: 'closed' }),
        'the pull request is merged': () => change(hub.pr, { merged: true }),
      },
      not_pass: { 'the verdict fails': () => facts({ verdict: 'fail' }) },
      below_min_score: {
        'the score is below the minimum': () => facts({ score: 7 }),
        'the score is not whole': () => facts({ score: 8.5 }),
        'the score is off the scale': () => facts({ score: 11 }),
        'the score is missing': () => facts({ score: null }),
      },
      incomplete: {
        'the review is incomplete': () => facts({ complete: false }),
      },
      uncommitted: {
        'it covered uncommitted changes': () => ({ reviewedUncommitted: true }),
      },
      head_moved: {
        'the reviewed commit is unknown': () => ({ reviewedHead: '' }),
        'new commits landed': () =>
          change(hub.pr, { head: { sha: OTHER_HEAD } }),
      },
      requester_not_connected: {
        'the person has no GitHub account': () => {
          mockDb.userConnections = [];
          return {};
        },
        'the person disconnected GitHub': () =>
          account({ status: 'DISCONNECTED' }),
        'the person must sign in to GitHub again': () =>
          account({ status: 'NEEDS_REAUTH' }),
        'the person’s GitHub login is unknown': () =>
          account({ githubLogin: null }),
      },
      requester_not_writer: {
        'the person can only read the repository': () =>
          onHub({ access: { ...ALICE, permission: 'read' } }),
        'the person’s login belongs to another account now': () =>
          onHub({ access: { id: 4242, permission: 'admin' } }),
        'the access lookup fails': () => onHub({ accessStatus: 502 }),
      },
    }),
  )('only comments when $name', async ({ name, arrange, reason }) => {
    approvedBefore();
    const aboutThePerson = reason.startsWith('requester');
    const stands = aboutThePerson || name === 'new commits landed';
    expect(await publish(arrange())).toMatchObject({
      status: 'published',
      approval: { state: 'not_approved', reason },
      counts: { dismissedApprovals: stands ? 0 : 1 },
    });
    expect(reviews()).toMatchObject([{ event: 'COMMENT' }]);
    expect('commit_id' in (reviews()[0] ?? {})).toBe(
      !['uncommitted', 'the reviewed commit is unknown'].some((one) =>
        [reason, name].includes(one),
      ),
    );
    expect(bodies('/dismissals')).toHaveLength(stands ? 0 : 1);
    if (!aboutThePerson) expect(accessLookups()).toEqual([]);
  });

  it('never approves a personal run on an organization’s repository', async () => {
    expect(await publish(personal(SITE))).toMatchObject({
      approval: { reason: 'personal_repo_not_owned' },
    });
    expect(reviews()).toMatchObject([{ event: 'COMMENT' }]);
  });
});

describe('posting', () => {
  const inline = {
    path: 'src/a.ts',
    body: 'inline note',
    line: 3,
    side: 'RIGHT' as const,
  };
  const file = {
    path: 'README.md',
    body: 'file note',
    subject_type: 'file' as const,
  };
  const payload = { body: TEXT, comments: [inline], replies: [] };

  it('retries a refused approval without inline comments, then only comments', async () => {
    allowApprovals();
    hub.reviewStatuses = [422, 422];
    expect(await publish({ payload })).toMatchObject({
      approval: { state: 'not_approved', reason: 'github_refused' },
      counts: { inline: 0, omitted: 1 },
    });
    expect(reviews()).toMatchObject([
      { event: 'APPROVE', commit_id: HEAD, comments: [{ line: 3 }] },
      { event: 'APPROVE', commit_id: HEAD, comments: [] },
      { event: 'COMMENT', comments: [] },
    ]);
    expect(reviews()[1]?.body).toContain('Inline comments omitted');
    expect(reviews()[2]?.body).not.toContain('Approved under');
  });

  it('retries a refused comment without inline comments, then without the commit, then gives up', async () => {
    hub.reviewStatuses = [422, 422];
    expect((await publish({ payload })).status).toBe('published');
    expect(reviews().map((one) => one.commit_id)).toEqual([
      HEAD,
      HEAD,
      undefined,
    ]);
    expect(reviews()[1]?.comments).toEqual([]);
    hub.reviewStatuses = [422, 422, 422];
    expect(await publish({ payload })).toEqual({
      status: 'failed',
      reason: 'github_error',
    });
  });

  it.each([401, 403, 404])(
    'frees the key when GitHub refuses the post with %s',
    async (status) => {
      hub.reviewStatuses = [status];
      expect(await publish()).toEqual({
        status: 'unavailable',
        reason: 'app_permissions_missing',
      });
      expect(mockDb.publications).toEqual([]);
    },
  );

  it.each<[string, number, Arrange]>([
    ['a review that can’t approve', 1, () => ({})],
    [
      'an approval',
      0,
      () => {
        allowApprovals();
        return {};
      },
    ],
    [
      'a review by someone who can’t push',
      0,
      () => {
        allowApprovals();
        return onHub({ accessStatus: 502 });
      },
    ],
  ])(
    'never posts %s twice when the outcome is unknown',
    async (_, dismissed, arrange) => {
      const unknown = { status: 'failed', reason: 'outcome_unknown' };
      approvedBefore();
      const again = request(arrange());
      hub.reviewStatuses = [dismissed === 0 ? 500 : 0];
      expect(await publishReview(again, deps)).toEqual(unknown);
      expect(await publishReview(again, deps)).toEqual(unknown);
      expect(reviews()).toHaveLength(1);
      expect(bodies('/dismissals')).toHaveLength(dismissed);
    },
  );

  it('posts file notes on the head and resolves only threads the app started on this pull request', async () => {
    hub.threads = new Map([
      ['mine', { mine: true }],
      ['mine-by-login', { login: 'review-app[bot]' }],
      ['other-pr', { mine: true, pr: 2 }],
      ['theirs', { mine: false }],
      ['theirs-by-login', { login: 'someone-else' }],
    ]);
    const replies = [...hub.threads.keys()].map((thread_id) => ({
      body: 'Fixed.',
      comment_id: 55,
      thread_id,
      action: 'resolve',
    }));
    const comments = [inline, file];
    expect(
      await publish({ payload: { body: TEXT, comments, replies } }),
    ).toMatchObject({
      counts: { inline: 1, fileLevel: 1, replies: 5, resolved: 2 },
    });
    expect(bodies('/pulls/1/comments')).toMatchObject([
      { subject_type: 'file', commit_id: HEAD, path: 'README.md' },
    ]);
    const resolved = bodies('/graphql').filter((body) =>
      String(body.query).includes('resolveReviewThread'),
    );
    expect(JSON.stringify(resolved.map((one) => one.variables))).toMatch(
      /^[^']*"mine"[^']*"mine-by-login"[^']*$/,
    );
    expect(resolved).toHaveLength(2);
  });

  it('dismisses a superseded approval, trying again next time if GitHub fails', async () => {
    approvedBefore();
    for (const [status, dismissedApprovals] of [
      [500, 0],
      [422, 1],
      [200, 0],
    ] as const) {
      hub.dismissalStatus = status;
      expect(await publish()).toMatchObject({ counts: { dismissedApprovals } });
    }
    expect(bodies('/dismissals')).toMatchObject([
      {},
      { message: "Superseded by a newer review that didn't pass." },
    ]);
  });
});

describe('repeating a request', () => {
  it('posts once per person and key, also for two at once, and keeps only a hash of the key', async () => {
    const first = request({ idempotencyKey: 'k'.repeat(3072) });
    const waiting = {
      ...deps,
      sleep: () => new Promise<void>((resolve) => setImmediate(resolve)),
    };
    const results = await Promise.all([
      publishReview(first, waiting),
      publishReview(first, waiting),
    ]);
    results.push(await publishReview(first, deps));
    expect(results[0]).toMatchObject({ status: 'published' });
    expect(results).toEqual([results[0], results[0], results[0]]);
    expect(reviews()).toHaveLength(1);
    expect(mockDb.publications[0]?.idempotencyKeyHash).toHaveLength(64);
    expect(JSON.stringify(mockDb.publications)).not.toContain('kkkk');

    mockMembers[`${OTHER_USER}:${ORG}`] = { orgId: 10, isPersonal: false };
    await publishReview({ ...first, actor: { userId: OTHER_USER } }, deps);
    expect(reviews()).toHaveLength(2);
  });

  it('answers unknown, without posting, when the first attempt never settles', async () => {
    const again = request();
    await publishReview(again, deps);
    change(mockDb.publications[0], { state: 'PENDING' });
    let clock = 0;
    const sleep = async (ms: number) => void (clock += ms);
    expect(
      await publishReview(again, { ...deps, now: () => clock, sleep }),
    ).toEqual({ status: 'failed', reason: 'outcome_unknown' });
    expect(reviews()).toHaveLength(1);
  });
});

it('takes the actor from the session and needs a key, and is offered only while the flag is on', async () => {
  const operation =
    webCorePullRequestReviewOperations(deps)['core.pullRequest.review.publish'];
  if (operation === undefined) throw new Error('not registered');
  const { actor, runOwner, idempotencyKey, ...review } = request();
  const unkeyed = { ...review, owner: runOwner };
  const params = { ...unkeyed, _meta: { idempotencyKey } };
  for (const bad of [{ ...params, actor }, unkeyed])
    await expect(
      operation.handle({ session: webCoreTestSession(USER), params: bad }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  expect(
    await operation.handle({ session: webCoreTestSession(OTHER_USER), params }),
  ).toEqual({ status: 'unavailable', reason: 'no_org_connection' });
  expect(
    await operation.handle({ session: webCoreTestSession(USER), params }),
  ).toMatchObject({ status: 'published' });
  expect(mockDb.publications).toMatchObject([{ requestedByUserId: USER }]);
  expect(await operation.available?.(webCoreTestSession(USER))).toBe(true);
  mockFlagOn = false;
  expect(await operation.available?.(webCoreTestSession(USER))).toBe(false);
});
