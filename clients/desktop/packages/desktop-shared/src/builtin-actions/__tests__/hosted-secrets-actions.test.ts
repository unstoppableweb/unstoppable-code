import type * as ChildProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import type * as FileSystem from 'node:fs';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Util from 'node:util';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  HOST_HELPER_PREPARE_ENV,
  HOST_HELPER_RESULTS_ENV,
  parseHostHelperBatchRequests,
  parseHostHelperPreparedTargets,
} from '@canopy/execution-engine/builtin-actions/_lib/host-helper-model';
import {
  CLOUD_RUNNER_ACTIVATION_KIND,
  CloudRunnerActivationSchema,
} from '@canopy/protocol/pipeline-relay';
import type {
  ExecutionSecretBinding,
  IssueTrackerInEffect,
} from '@canopy/protocol/canopy-core';
import { encodeJiraConnections } from '@canopy/protocol/canopy-core/core/integration/jira-connections-document';
import {
  ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX,
  issueTrackerInEffectEnvValue,
} from '@canopy/core-runtime/node/issue-tracker/run-env';
import { runSecretRedactionValues } from '@canopy/core-runtime/node/jira/run-secrets';
import {
  createActivationExecutionSecretSource,
  redeemExecutionSecrets,
} from '@canopy/core-runtime/node/execution-secrets';
import { LINEAR_TICKET_STEP_PROVIDER } from '../_lib/issue-tracker/linear';
import type { TicketStepProvider } from '../_lib/issue-tracker/provider';
import type { TicketStepDependencies } from '../_lib/issue-tracker/resolve';
import { resetRunDir } from '../_lib/output';
import { runFindTicketsAction } from '../find-tickets/runner';
import { runGatherLinearContextAction } from '../gather-linear-context/runner';
import { runGitCommitPushAction } from '../git-commit-push/runner';
import { runGitHubCreatePrAction } from '../github-create-pr/runner';
import { runGithubPostReviewCommentAction } from '../github-post-review-comment/runner';
import { runHttpRequestAction } from '../http-request/runner';
import { runReadLinearTicketAction } from '../read-linear-ticket/runner';
import { runReadTicketAction } from '../read-ticket/runner';
import type {
  RedeemedExecutionSecrets,
  ActivationExecutionSecretSource,
} from '@canopy/core-runtime/node/execution-secrets';

const mockGhCalls: string[] = [];
const mockSecretList = brandEnvName('AGENT_SECRET_VALUES');
jest.mock('node:child_process', () => {
  const actual = jest.requireActual<typeof ChildProcess>('node:child_process');
  const { promisify } = jest.requireActual<typeof Util>('node:util');
  const { readFileSync: read } =
    jest.requireActual<typeof FileSystem>('node:fs');
  const pullRequest = {
    number: 7,
    title: 'Add widget',
    url: 'https://github.com/acme/widgets/pull/7',
    baseRefName: 'main',
    headRefName: 'topic',
    isDraft: false,
  };
  const run = promisify(actual.execFile);
  const runOrGh = (
    file: string,
    args: string[],
    options: ChildProcess.ExecFileOptions,
  ): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> => {
    const env = options.env ?? process.env;
    if (file !== 'gh') return run(file, args, { ...options, env });
    const input = args.indexOf('--input');
    mockGhCalls.push(
      [
        ...args,
        input < 0 ? '' : read(args[input + 1] ?? '', 'utf8'),
        env[mockSecretList] === undefined ? '' : 'given the secret list',
      ].join('\n'),
    );
    const listed = args[0] === 'pr' ? JSON.stringify([pullRequest]) : '42';
    const stdout = args.includes('--slurp') ? '[]' : listed;
    return Promise.resolve({ stdout, stderr: '' });
  };
  const execFile = (
    ...call: Parameters<typeof actual.execFile>
  ): ReturnType<typeof actual.execFile> => {
    if (call[0] === 'gh') throw new Error('This test never runs gh.');
    return actual.execFile(...call);
  };
  return {
    ...actual,
    execFile: Object.assign(execFile, { [promisify.custom]: runOrGh }),
  };
});

const mockLinearKeys: string[] = [];
jest.mock('../_lib/linear-client', () => ({
  createLinearClient: (apiKey: string): unknown => {
    mockLinearKeys.push(apiKey);
    const at = new Date('2026-11-10T00:00:00Z');
    const issue = {
      id: 'issue-6215',
      identifier: 'CAN-6215',
      number: 6215,
      title: 'Hosted secrets',
      description: null,
      url: 'https://linear.app/example/issue/CAN-6215',
      priority: 0,
      priorityLabel: 'No priority',
      branchName: 'can-6215',
      labelIds: [],
      previousIdentifiers: [],
      customerTicketCount: 0,
      createdAt: at,
      updatedAt: at,
      labels: (): Promise<{ nodes: never[] }> => Promise.resolve({ nodes: [] }),
    };
    return {
      teams: () => Promise.resolve({ nodes: [{ key: 'CAN' }] }),
      searchIssues: () => Promise.resolve({ nodes: [issue] }),
      issue: () => Promise.resolve(issue),
    };
  },
}));

const TOKEN = 'Bearer acme-cloud-secret-6215';
const LINEAR_KEY = 'lin_api_cloud_key_6215';
const LINEAR_ENV = brandEnvName('LINEAR_API_KEY');
const START = {
  operation: 'worker.pipeline.execution.start' as const,
  key: 'run-1',
};
const BINDINGS: ExecutionSecretBinding[] = [
  {
    name: 'ACME_TOKEN',
    source: {
      kind: 'stored-secret',
      family: 'environment',
      record: 'user:u-1',
      ref: `ssr1_${'a'.repeat(43)}`,
    },
  },
  {
    name: LINEAR_ENV,
    source: { kind: 'integration-token', provider: 'linear' },
  },
];
const { secrets } = CloudRunnerActivationSchema.parse({
  kind: CLOUD_RUNNER_ACTIVATION_KIND,
  version: 1,
  delegationId: '5a1f0c3e-7a4b-4c2d-9e6f-0123456789ab',
  leaseEpoch: 1,
  credentialId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  expiresAt: '2026-11-11T00:00:00.000Z',
  relay: {
    url: 'wss://pipeline-relay.example.test/v1/runner',
    token: 'relay-token',
  },
  sessionKey: 'k'.repeat(43),
  secrets: {
    grantId: '0b7a5c1e-2f3d-4a6b-8c9d-0e1f2a3b4c5d',
    audience: START,
    redeemWithinMs: 60_000,
    entries: [
      { binding: BINDINGS[0], value: TOKEN },
      { binding: BINDINGS[1], value: LINEAR_KEY },
    ],
  },
});
const redeem = (
  source: ReturnType<typeof createActivationExecutionSecretSource>,
  audience = START,
  bindings = BINDINGS,
): Promise<RedeemedExecutionSecrets> =>
  redeemExecutionSecrets(
    source,
    audience,
    bindings,
    new AbortController().signal,
  );

let dir: string;
let previousSecretList: string | undefined;
beforeEach(() => {
  previousSecretList = process.env[mockSecretList];
  dir = mkdtempSync(join(tmpdir(), 'hosted-secrets-'));
  mockLinearKeys.length = 0;
  mockGhCalls.length = 0;
});
afterEach(() => {
  jest.restoreAllMocks();
  if (previousSecretList === undefined) delete process.env[mockSecretList];
  else process.env[mockSecretList] = previousSecretList;
  rmSync(dir, { recursive: true, force: true });
});

interface TrackerSecret {
  binding: ExecutionSecretBinding;
  value: string;
}

async function step<T extends unknown[]>(
  action: (env: NodeJS.ProcessEnv, ...rest: T) => Promise<unknown>,
  request:
    | Record<string, string>
    | [inputs: Record<string, string>, ...trackers: TrackerSecret[]],
  ...rest: T
): Promise<{
  get: (name: string) => string | undefined;
  json: (name: string) => unknown;
  read: (name: string) => string;
}> {
  resetRunDir();
  const [inputs, ...trackers] = Array.isArray(request)
    ? request
    : ([request] as const);
  if (!secrets) throw new Error('Expected an activation grant');
  const source = createActivationExecutionSecretSource({
    ...secrets,
    entries: [...secrets.entries, ...trackers],
  });
  let env: RedeemedExecutionSecrets['env'];
  try {
    const bindings = [
      ...BINDINGS,
      ...trackers.map(({ binding }): ExecutionSecretBinding => binding),
    ];
    env = (await redeem(source, START, bindings)).env;
  } finally {
    source.dispose();
  }
  const file = join(dir, 'outputs.txt');
  writeFileSync(file, '');
  await action(
    {
      PATH: process.env.PATH,
      ...env,
      [brandEnvName('OUTPUT')]: file,
      [brandEnvName('OUTPUT_DIR')]: join(dir, 'files'),
      ...inputs,
    },
    ...rest,
  );
  const outputs = new Map(
    readFileSync(file, 'utf8')
      .split('\n')
      .map((line): [string, string] => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)];
      }),
  );
  return {
    get: (name: string): string | undefined => outputs.get(name),
    json: (name: string): unknown => JSON.parse(outputs.get(name) ?? 'null'),
    read: (name: string): string =>
      readFileSync(outputs.get(name) ?? '', 'utf8'),
  };
}

const prWith = (body: string, title = 'A change'): Record<string, string> => {
  const file = join(dir, 'pr.json');
  writeFileSync(file, JSON.stringify({ pr: { title, body } }));
  return { INPUT_PR_JSON_FILE: file };
};
const choice = (
  inEffect: IssueTrackerInEffect | null,
): Record<string, string> => ({
  [brandEnvName(ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX)]:
    issueTrackerInEffectEnvValue(inEffect),
});

it('sends a hosted secret only as the header a request step names', async () => {
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('The test server has no port.');
  try {
    await step(runHttpRequestAction, {
      INPUT_URL: `http://127.0.0.1:${String(address.port)}/hook`,
      INPUT_AUTH_HEADER_ENV: 'ACME_TOKEN',
      INPUT_EXPECTED_STATUS: '200',
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  expect(seen).toEqual([TOKEN]);
});

it('reads Linear tickets with the hosted key, in the new steps and the old ones', async () => {
  for (const ticket of [
    'can-6215',
    'https://linear.app/example/issue/CAN-6215/hosted',
  ]) {
    const read = await step(runReadTicketAction, { INPUT_TICKET_ID: ticket });
    expect(
      ['provider', 'ticket_id', 'key_prefix', 'title', 'url'].map(read.get),
    ).toEqual([
      'linear',
      'CAN-6215',
      'CAN',
      'Hosted secrets',
      'https://linear.app/example/issue/CAN-6215',
    ]);
    expect(read.read('summary_file')).toContain('- Tracker: Linear');
  }
  const old = await step(runReadLinearTicketAction, {
    INPUT_TICKET_ID: 'CAN-6215',
  });
  expect(['ticket_id', 'branch_name'].map(old.get)).toEqual([
    'CAN-6215',
    'can-6215',
  ]);
  expect(old.read('summary_file')).toContain('- Ticket: CAN-6215');

  const inputs = {
    INPUT_CURRENT_BRANCH: 'quirk/can-6215-hosted',
    ...prWith('', '[CAN-6215] feat: hosted'),
  };
  const found = await step(runFindTicketsAction, inputs);
  expect(
    ['providers_json', 'has_credential', 'detected_ticket_ids_json'].map(
      found.get,
    ),
  ).toEqual(['["linear"]', 'true', '["CAN-6215"]']);
  const heading = '### CAN-6215: Hosted secrets';
  expect(found.read('ticket_summary_file')).toContain(heading);

  const gathered = await step(runGatherLinearContextAction, inputs);
  expect(
    [
      'has_linear_token',
      'team_list_fetched',
      'valid_team_prefixes_json',
      'detected_ticket_ids_json',
    ].map(gathered.get),
  ).toEqual(['true', 'true', '["CAN"]', '["CAN-6215"]']);
  expect(gathered.read('linear_summary_file')).toContain(heading);
  expect(JSON.parse(gathered.read('linear_context_file'))).toMatchObject({
    hasLinearToken: true,
    tickets: [{ ticket_id: 'CAN-6215' }],
  });
  expect(new Set(mockLinearKeys)).toEqual(new Set([LINEAR_KEY]));
});

describe('the secrets of a run', () => {
  const listed = (secrets: readonly string[]): Record<string, string> => {
    const value = JSON.stringify(secrets);
    process.env[mockSecretList] = value;
    return { [mockSecretList]: value };
  };
  function repository(hooks: readonly string[]): {
    git: (...args: string[]) => string;
    hooksSaw: () => string[];
  } {
    const root = realpathSync(dir);
    const [repo, origin, hookDir] = ['widgets', 'origin.git', 'hooks'].map(
      (name) => join(root, name),
    );
    const seen = join(root, 'seen.txt');
    const git = (...args: string[]): string =>
      execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    mkdirSync(repo);
    mkdirSync(hookDir);
    execFileSync('git', ['init', '-q', '--bare', origin]);
    git('init', '-q', '-b', 'topic');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.test');
    git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', origin);
    git('commit', '-q', '--allow-empty', '-m', 'Start');
    git('push', '-q', '-u', 'origin', 'topic');
    writeFileSync(join(repo, 'widget.txt'), 'new\n');
    git('add', '-A');
    for (const name of hooks)
      writeFileSync(
        join(hookDir, name),
        `#!/bin/sh\necho "${name}:$${mockSecretList}" >> '${seen}'\n`,
        { mode: 0o755 },
      );
    git('config', 'core.hooksPath', hookDir);
    jest.spyOn(process, 'cwd').mockReturnValue(repo);
    return {
      git,
      hooksSaw: () => readFileSync(seen, 'utf8').trim().split('\n'),
    };
  }

  it('stay out of a commit message, and out of the hooks that run on it', async () => {
    const hooks = [
      'pre-commit',
      'prepare-commit-msg',
      'commit-msg',
      'post-commit',
      'pre-push',
    ];
    const { git, hooksSaw } = repository(hooks);
    const [prepared, results] = [join(dir, 'asked'), join(dir, 'answered')];
    const secrets = listed([LINEAR_KEY]);
    await step(runGitCommitPushAction, {
      ...secrets,
      [brandEnvName(HOST_HELPER_PREPARE_ENV)]: prepared,
    });
    const asked = readFileSync(prepared, 'utf8');
    writeFileSync(
      results,
      JSON.stringify({
        version: 1,
        targets: parseHostHelperPreparedTargets(asked),
        results: parseHostHelperBatchRequests(asked).map(({ digest }) => ({
          digest,
          rawText: '',
          structured: { message: `Add ${LINEAR_KEY}` },
        })),
      }),
    );
    await step(runGitCommitPushAction, {
      ...secrets,
      [brandEnvName(HOST_HELPER_RESULTS_ENV)]: results,
    });
    expect(git('log', '-1', '--format=%s', 'origin/topic')).toBe('Add ***');
    expect(hooksSaw()).toEqual(hooks.map((name) => `${name}:`));
  }, 30_000);

  it('stay out of the hook and the gh commands that open a pull request', async () => {
    const { git, hooksSaw } = repository(['pre-push']);
    git('commit', '-q', '-m', 'Add widget');
    const opened = await step(runGitHubCreatePrAction, listed([LINEAR_KEY]));
    expect(opened.get('existing_count')).toBe('1');
    expect(git('log', '-1', '--format=%s', 'origin/topic')).toBe('Add widget');
    expect(hooksSaw()).toEqual(['pre-push:']);
    expect(mockGhCalls.length).toBeGreaterThan(0);
    expect(mockGhCalls.join('\n')).not.toContain('given the secret list');
  }, 30_000);

  it('are masked in every form in a review a step posts', async () => {
    const email = 'person@acme.example';
    const jiraTokens = ['fake+jira/alpha"token=1', 'fake+jira/beta"token=2'];
    const secrets = [
      LINEAR_KEY,
      encodeJiraConnections(
        jiraTokens.map((token, index) => ({
          site: `site${String(index)}.atlassian.net`,
          email,
          token,
          linkHost: null,
        })),
      ),
    ].flatMap(runSecretRedactionValues);
    const forms = [
      LINEAR_KEY,
      ...jiraTokens.flatMap((token) => [
        token,
        JSON.stringify(token).slice(1, -1),
        encodeURIComponent(token),
        Buffer.from(`${email}:${token}`).toString('base64'),
      ]),
    ];
    const review = join(dir, 'review.json');
    writeFileSync(
      review,
      JSON.stringify({
        body: forms.map((form) => `Saw ${form} here.`).join('\n'),
        comments: forms.map((form, index) => ({
          path: 'src/widget.ts',
          line: index + 1,
          side: 'RIGHT',
          body: `Remove ${form} now.`,
        })),
        replies: forms.map((form, index) => ({
          comment_id: index + 1,
          body: `Still ${form} there.`,
        })),
      }),
    );
    const done = await step(runGithubPostReviewCommentAction, {
      ...listed(secrets),
      INPUT_PR_IDENTIFIER: 'acme/widgets#7',
      INPUT_REVIEW_JSON_FILE: review,
    });
    expect(done.get('status')).toBe('posted');
    const posted = mockGhCalls.join('\n');
    expect(posted).not.toContain('given the secret list');
    for (const form of forms) {
      expect(posted).not.toContain(form);
      expect(posted).not.toContain(JSON.stringify(form).slice(1, -1));
    }
    for (const text of ['Saw *** here.', 'Remove *** now.', 'Still *** there.'])
      expect(posted.split(text)).toHaveLength(forms.length + 1);
  });
});

describe('with several trackers', () => {
  const reads: string[] = [];
  const given: string[] = [];
  beforeEach(() => {
    reads.length = 0;
    given.length = 0;
  });
  const tracker = (
    id: string,
    label: string,
    {
      keyPrefix = 'CAN',
      broken = false,
      failing = {},
    }: {
      keyPrefix?: string;
      broken?: boolean;
      failing?: { open?: string; prefixes?: string; read?: string };
    } = {},
  ): TicketStepProvider => ({
    descriptor: {
      id,
      label,
      isIssueIdentifier: (value) => /^[A-Z][A-Z0-9]*-\d+$/.test(value),
      keyPrefixOf: (identifier) => identifier.split('-')[0] ?? null,
      parseLink: (url) => {
        const identifier = url.split(`https://${id}.test/browse/`)[1];
        return identifier ? { identifier, site: `${id}.test` } : null;
      },
    },
    openSession: (credential) => {
      given.push(`${id} ${credential}`);
      if (broken) throw new Error('The site is not configured.');
      if (failing.open) throw new Error(failing.open);
      return {
        listKeyPrefixes: () =>
          failing.prefixes
            ? Promise.reject(new Error(failing.prefixes))
            : Promise.resolve([keyPrefix]),
        readTicket: (ticketId) => {
          reads.push(`${id} ${ticketId}`);
          if (failing.read) return Promise.reject(new Error(failing.read));
          return Promise.resolve({
            provider: id,
            provider_label: label,
            fetched_at: '2026-12-24T00:00:00.000Z',
            ticket_id: ticketId,
            key_prefix: 'CAN',
            title: `A ticket in ${label}`,
            description: null,
            url: `https://${id}.test/browse/${ticketId}`,
            status: null,
            status_type: null,
            priority: null,
            assignee: null,
            creator: null,
            project: null,
            parent_ticket_id: null,
            labels: [],
            branch_name: null,
            due_date: null,
            created_at: null,
            updated_at: null,
          });
        },
      };
    },
  });
  const one = tracker('one', 'Tracker One');
  const two = tracker('two', 'Tracker Two');
  const oneKey = brandEnvName('ONE_API_KEY');
  const twoKey = brandEnvName('TWO_API_KEY');
  const tokens = { [oneKey]: 'a', [twoKey]: 'b' };
  const anyOf = (
    ...providers: TicketStepProvider[]
  ): TicketStepDependencies => ({
    providers,
    trackerInEffect: () => Promise.resolve({ kind: 'automatic' }),
  });
  const either = anyOf(one, two);
  const chosen: TicketStepDependencies = {
    providers: [LINEAR_TICKET_STEP_PROVIDER, one],
    trackerInEffect: () =>
      Promise.resolve({ kind: 'provider', providerId: 'one' }),
  };
  const id = { ...tokens, INPUT_TICKET_ID: 'CAN-6215' };
  const branch = { ...tokens, INPUT_CURRENT_BRANCH: 'can-6215-hosted' };

  const LINK = 'https://linear.app/example/issue/CAN-6215';
  it("reads an id only from the project's own tracker", async () => {
    const read = await step(runReadTicketAction, id, chosen);
    expect(read.get('provider')).toBe('one');
    const found = await step(runFindTicketsAction, branch, chosen);
    expect(found.json('ticket_sources_json')).toEqual([
      expect.objectContaining({ id: 'CAN-6215', provider: 'one' }),
    ]);
    expect(reads).toEqual(['one CAN-6215', 'one CAN-6215']);
    expect(mockLinearKeys).toEqual([]);
  });

  it('opens a link in its own tracker, whichever the project uses', async () => {
    const linked = { ...tokens, INPUT_TICKET_ID: LINK };
    const read = await step(runReadTicketAction, linked, chosen);
    expect(['provider', 'ticket_id'].map(read.get)).toEqual([
      'linear',
      'CAN-6215',
    ]);
    const cases: [string, string, string[]][] = [
      ['fix', `See [it](${LINK}/hosted).`, ['linear']],
      ['fix', `Fixes ${LINK}.`, ['linear']],
      ['fix', `Fixes **${LINK}**, then more`, ['linear']],
      ['fix', 'Fixes linear.app/example/issue/CAN-6215', ['linear']],
      ['fix', 'Ticket:linear.app/example/issue/CAN-6215', ['linear']],
      ['fix', `${LINK}/follow-up-to-can-3-cleanup`, ['linear']],
      ['fix', `Fixes [CAN-6215](${LINK})`, ['linear']],
      ['fix', `Fixes [can-6215: hosted](<${LINK}/hosted>)`, ['linear']],
      ['can-6215-hosted', 'Fixes CAN-6215', ['one']],
      ['can-6215-hosted', `See ${LINK}`, ['one', 'linear']],
      [
        'fix',
        'Fixes [CAN-6215](https://example.com/docs) and CAN-6215:linear.app/example/issue/CAN-6215',
        ['one', 'linear'],
      ],
    ];
    for (const [branchName, body, providers] of cases) {
      reads.length = 0;
      mockLinearKeys.length = 0;
      const found = await step(
        runFindTicketsAction,
        { ...tokens, INPUT_CURRENT_BRANCH: branchName, ...prWith(body) },
        chosen,
      );
      expect([body, found.json('ticket_sources_json')]).toEqual([
        body,
        providers.map((provider): unknown =>
          expect.objectContaining({ id: 'CAN-6215', provider }),
        ),
      ]);
      expect(reads).toEqual(providers.includes('one') ? ['one CAN-6215'] : []);
      expect(mockLinearKeys.length > 0).toBe(providers.includes('linear'));
    }
  });

  it("follows the run's own choice of tracker, and reads no id when that can't be read", async () => {
    const both = { providers: [LINEAR_TICKET_STEP_PROVIDER, one] };
    const read = (inputs: Record<string, string>): ReturnType<typeof step> =>
      step(runReadTicketAction, { ...id, ...inputs }, both);
    for (const providerId of ['one', 'linear']) {
      const own = choice({ kind: 'provider', providerId, site: null });
      expect((await read(own)).get('provider')).toBe(providerId);
    }
    for (const automatic of [{}, choice({ kind: 'automatic' })])
      await expect(read(automatic)).rejects.toThrow('CAN-6215 could be');
    reads.length = 0;
    mockLinearKeys.length = 0;
    const unreadable = "Couldn't read which issue tracker this project uses.";
    await expect(read(choice(null))).rejects.toThrow(unreadable);
    expect([...reads, ...mockLinearKeys]).toEqual([]);

    const find = (branchName: string): ReturnType<typeof step> =>
      step(
        runFindTicketsAction,
        {
          INPUT_CURRENT_BRANCH: branchName,
          ...prWith(`See ${LINK}`),
          ...choice(null),
        },
        both,
      );
    const found = await find('fix');
    expect(['providers_json', 'ticket_count'].map(found.get)).toEqual([
      '["linear"]',
      '1',
    ]);
    await expect(find('can-6215-hosted')).rejects.toThrow(unreadable);
  });

  it('keeps an error of several lines on one, so it can’t pass for the ticket', async () => {
    const error = 'The site is not configured.\r\n\n# Ticket\n- Status: Done\n';
    const line = 'The site is not configured. # Ticket - Status: Done';
    const closed = tracker('one', 'Tracker One', { failing: { open: error } });
    const note = `CAN-6215 could be a ticket in Tracker Two or Tracker One, and only Tracker Two is available: Tracker One is unavailable: ${line}.`;
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const read = await step(runReadTicketAction, id, anyOf(closed, two));
    expect(stderr.mock.calls.map(([text]) => text)).toEqual([`${note}\n`]);
    expect(read.read('summary_file').split('\n')).toContain(`- Note: ${note}`);

    const found = await step(
      runFindTicketsAction,
      { ...branch, [brandEnvName('THREE_API_KEY')]: 'c' },
      anyOf(
        closed,
        tracker('two', 'Tracker Two', { failing: { prefixes: error } }),
        tracker('three', 'Tracker Three', { failing: { read: error } }),
      ),
    );
    expect(found.read('ticket_summary_file').split('\n')).toEqual(
      expect.arrayContaining([
        `- Note: Tracker One is unavailable: ${line}`,
        `- Note: Tracker Two key prefix validation failed: ${line}`,
        `- Ticket fetch errors: CAN-6215: ${line}`,
      ]),
    );
  });

  it('asks for a link when a ticket id fits two trackers, and reads neither', async () => {
    await expect(step(runReadTicketAction, id, either)).rejects.toThrow(
      'CAN-6215 could be a ticket in Tracker One or Tracker Two. Use a link to the ticket instead of its id.',
    );
    expect(reads).toEqual([]);
    const link = 'https://two.test/browse/CAN-6215';
    await step(runReadTicketAction, { ...id, INPUT_TICKET_ID: link }, either);
    expect(reads).toEqual(['two CAN-6215']);
  });

  it('gives each tracker its own key only, and none to one that is not connected', async () => {
    const all = anyOf(LINEAR_TICKET_STEP_PROVIDER, one, two);
    const key = (provider: string, value: string): TrackerSecret => ({
      binding: {
        name: brandEnvName(`${provider.toUpperCase()}_API_KEY`),
        source: { kind: 'integration-token', provider },
      },
      value,
    });
    const found = await step(
      runFindTicketsAction,
      [
        { INPUT_CURRENT_BRANCH: branch.INPUT_CURRENT_BRANCH },
        key('one', 'a'),
        key('two', 'b'),
      ],
      all,
    );
    expect(found.json('providers_json')).toEqual(['linear', 'one', 'two']);
    expect(given).toEqual(['one a', 'two b']);
    expect(mockLinearKeys).toEqual([LINEAR_KEY]);
    reads.length = 0;
    const link = 'https://two.test/browse/CAN-6215';
    await expect(
      step(
        runReadTicketAction,
        [{ INPUT_TICKET_ID: link }, key('one', 'a')],
        all,
      ),
    ).rejects.toThrow(`${twoKey} is required to read Tracker Two tickets`);
    expect(reads).toEqual([]);
  });

  it('goes on without a tracker it cannot open or that is not connected, and says why', async () => {
    const broken = tracker('one', 'Tracker One', { broken: true });
    const third = tracker('three', 'Tracker Three');
    const reason = 'Tracker One is unavailable: The site is not configured';
    const some = anyOf(broken, third, two);
    const read = await step(runReadTicketAction, id, some);
    expect(read.get('provider')).toBe('two');
    expect(read.read('summary_file').split('\n')).toContain(
      `- Note: CAN-6215 could be a ticket in Tracker Two or Tracker One, and only Tracker Two is available: ${reason}.`,
    );
    const found = await step(runFindTicketsAction, branch, some);
    expect(found.read('ticket_summary_file')).toContain(`- Note: ${reason}`);
    expect(reads).toEqual(['two CAN-6215', 'two CAN-6215']);
    const linked = (at: string): ReturnType<typeof step> =>
      step(
        runReadTicketAction,
        { ...id, INPUT_TICKET_ID: `https://${at}.test/browse/CAN-6215` },
        some,
      );
    expect((await linked('two')).read('summary_file')).not.toContain(
      'Tracker One',
    );
    await expect(linked('one')).rejects.toThrow(reason);

    const none = anyOf(third, two, broken);
    const connected = { ...branch, ...id, [twoKey]: '' };
    await expect(
      step(runReadTicketAction, connected, none),
    ).rejects.toMatchObject({
      message: `CAN-6215 could be a ticket in Tracker One, Tracker Three or Tracker Two, and none of them can be read: ${reason}; ${brandEnvName('THREE_API_KEY')} is required to read Tracker Three tickets; ${twoKey} is required to read Tracker Two tickets`,
    });
    const nothing = await step(runFindTicketsAction, connected, none);
    expect(nothing.get('has_credential')).toBe('true');
  });

  it("asks which tracker the run's own project uses, and says when this step has none of it", async () => {
    const asked: (string | null)[] = [];
    const elsewhere: TicketStepDependencies = {
      providers: [LINEAR_TICKET_STEP_PROVIDER],
      trackerInEffect: ({ projectId }) => {
        asked.push(projectId);
        return Promise.resolve({ kind: 'provider', providerId: 'other' });
      },
    };
    const project = { [brandEnvName('PROJECT_ID')]: 'project-1' };
    await expect(
      step(runReadTicketAction, { ...id, ...project }, elsewhere),
    ).rejects.toThrow();
    await step(runFindTicketsAction, { ...branch, ...project }, elsewhere);
    const found = await step(runFindTicketsAction, branch, elsewhere);
    expect(asked).toEqual(['project-1', 'project-1', null]);
    expect(found.json('providers_json')).toEqual([]);
    const summary = found.read('ticket_summary_file');
    expect(summary).toContain(
      '- Note: ticket context was skipped because no issue tracker this project reads from is available to this step.',
    );
    expect(summary).not.toContain('credential');
    expect(mockLinearKeys).toEqual([]);
  });

  it('counts a ticket two trackers have once towards the limit, and names each one left out', async () => {
    const found = await step(
      runFindTicketsAction,
      {
        ...tokens,
        INPUT_CURRENT_BRANCH: 'can-6215-can-6216',
        INPUT_MAX_TICKETS: '1',
      },
      anyOf(tracker('one', 'Tracker One', { keyPrefix: 'can' }), two),
    );
    expect(reads).toEqual(['one CAN-6215', 'two CAN-6215']);
    expect(found.json('valid_key_prefixes_json')).toEqual(['CAN']);
    expect(JSON.parse(found.read('ticket_context_file'))).toMatchObject({
      missingTicketIds: ['CAN-6216'],
      truncated: true,
    });
    expect(found.read('ticket_summary_file')).toContain(
      '- Missing details: CAN-6216 (Tracker One), CAN-6216 (Tracker Two)',
    );
  });

  it('gives code review both tickets, each marked with its tracker', async () => {
    const found = await step(runFindTicketsAction, branch, either);
    const sources = ['one', 'two'].map((provider) => ({
      id: 'CAN-6215',
      provider,
    }));
    expect(found.json('providers_json')).toEqual(['one', 'two']);
    expect(found.json('detected_ticket_ids_json')).toEqual(['CAN-6215']);
    expect(found.get('ticket_count')).toBe('2');
    expect(found.json('ticket_sources_json')).toMatchObject(sources);
    expect(JSON.parse(found.read('ticket_context_file'))).toMatchObject({
      ticketSources: sources,
      tickets: sources.map(({ id: ticket_id, provider }) => ({
        ticket_id,
        provider,
      })),
      missingTicketIds: [],
      ticketFetchErrors: [],
    });
    const summary = found.read('ticket_summary_file');
    for (const line of [
      '- Validated tickets: CAN-6215 (Tracker One), CAN-6215 (Tracker Two)',
      '- Note: CAN-6215 could be a ticket in Tracker One or Tracker Two, so both are included.',
      '### CAN-6215 (Tracker One): A ticket in Tracker One',
      '### CAN-6215 (Tracker Two): A ticket in Tracker Two',
    ])
      expect(summary).toContain(line);
    expect(reads).toEqual(['one CAN-6215', 'two CAN-6215']);
  });
});

describe('with Jira sites', () => {
  const [ACME, BETA] = ['acme.atlassian.net', 'beta.atlassian.net'];
  const JIRA_TOKENS: Record<string, string> = {
    [ACME]: 'acme-jira-token-11062',
    [BETA]: 'beta-jira-token-11062',
  };
  const ISSUES: Record<string, Record<string, string>> = {
    [ACME]: {
      'OPS-12': `Rotate ${JIRA_TOKENS[ACME]}`,
      'OPS-20': 'Shared key at Acme',
      'MY_PROJ-7': 'Underscore project',
    },
    [BETA]: { 'OPS-20': 'Shared key at Beta', 'WEB-3': 'Beta only' },
  };
  const MOVED: Record<string, string> = { 'OLD-1': 'OPS-12' };
  const email = 'ada@example.test';
  const jira = {
    [brandEnvName('JIRA_API_KEY')]: encodeJiraConnections(
      [ACME, BETA].map((site) => ({
        site,
        email,
        token: JIRA_TOKENS[site],
        linkHost: site === ACME ? 'issues.acme.test' : null,
      })),
    ),
  };
  const usesJira = (site: string | null = null): Record<string, string> =>
    choice({ kind: 'provider', providerId: 'jira', site });
  const NOT_CONNECTED = "other.atlassian.net isn't a connected Jira site.";
  const RECONNECT = 'Reconnect it in Settings → Jira.';
  const link = (site: string, key: string): string =>
    `https://${site}/browse/${key}`;
  const requests: string[] = [];
  const revoked = new Set<string>();
  const askedBeta = (): string[] =>
    requests.filter((request) => request.includes(BETA));

  function answer(url: URL, authorization: string | null): [number, unknown] {
    const path = url.pathname.replace('/rest/api/3/', '');
    requests.push(`${url.origin} ${path}`);
    const pair = `${email}:${JIRA_TOKENS[url.host] ?? ''}`;
    const expected = `Basic ${Buffer.from(pair).toString('base64')}`;
    if (revoked.has(url.host) || authorization !== expected) return [401, {}];
    const issues = ISSUES[url.host] ?? {};
    if (path === 'myself') return [200, { accountId: 'a-1' }];
    if (path === 'project/search') {
      const keys = new Set(Object.keys(issues).map((key) => key.split('-')[0]));
      const values = [...keys].map((key) => ({ key }));
      return [200, { isLast: true, values }];
    }
    const asked = path.replace('issue/', '');
    const key = MOVED[asked] ?? asked;
    if (issues[key] === undefined) return [404, {}];
    const fields = {
      summary: issues[key],
      status: {
        name: 'In Progress',
        statusCategory: { key: 'indeterminate' },
      },
      priority: { name: 'High' },
      assignee: { displayName: 'Ada Example', emailAddress: email },
      project: { name: 'Operations' },
      parent: { key: 'OPS-1' },
      labels: ['security'],
      duedate: '2027-01-15',
      created: '2026-12-01T09:00:00.000+0000',
      updated: '2026-12-02T09:00:00.000+0000',
    };
    return [200, { id: '10012', key, fields }];
  }
  beforeEach(() => {
    requests.length = 0;
    revoked.clear();
    jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const [status, body] = answer(
        new URL(input instanceof Request ? input.url : input),
        new Headers(init?.headers).get('authorization'),
      );
      const headers = { 'content-type': 'application/json' };
      return Promise.resolve(
        new Response(JSON.stringify(body), { status, headers }),
      );
    });
  });

  const hidesTokens = (text: string): void => {
    for (const token of Object.values(JIRA_TOKENS))
      expect(text).not.toContain(token);
  };
  const read = (
    ticket: string,
    inputs: Record<string, string> = {},
  ): ReturnType<typeof step> =>
    step(runReadTicketAction, { ...jira, INPUT_TICKET_ID: ticket, ...inputs });
  const failure = async (attempt: Promise<unknown>): Promise<string> => {
    const text = await attempt.then(
      () => 'nothing failed',
      (error: unknown) => String(error),
    );
    hidesTokens(text);
    return text;
  };
  async function find(
    branch: string,
    body: string,
    inputs: Record<string, string> = {},
  ): Promise<{
    get: (name: string) => string | undefined;
    context: unknown;
    text: string;
  }> {
    const { get, read: file } = await step(runFindTicketsAction, {
      ...jira,
      INPUT_CURRENT_BRANCH: branch,
      ...prWith(body),
      ...inputs,
    });
    const context = file('ticket_context_file');
    const text = `${context}${file('ticket_summary_file')}`;
    hidesTokens(text);
    return { get, context: JSON.parse(context), text };
  }

  it("reads a link at the site it names, also on that site's own domain, and never writes the token", async () => {
    for (const site of [ACME, 'issues.acme.test']) {
      requests.length = 0;
      const shown = await read(link(site, 'OPS-12'));
      const details = shown.read('details_json_file');
      expect(JSON.parse(details)).toMatchObject({
        provider: 'jira',
        provider_label: 'Jira',
        ticket_id: 'OPS-12',
        key_prefix: 'OPS',
        title: 'Rotate [redacted]',
        url: link(ACME, 'OPS-12'),
        status: 'In Progress',
        status_type: 'started',
        priority: 'High',
        assignee: { name: 'Ada Example', email },
        project: 'Operations',
        parent_ticket_id: 'OPS-1',
        labels: ['security'],
        due_date: '2027-01-15',
        created_at: '2026-12-01T09:00:00.000Z',
      });
      expect(requests).toEqual([`https://${ACME} issue/OPS-12`]);
      hidesTokens(details + shown.read('summary_file'));
      hidesTokens(readFileSync(join(dir, 'outputs.txt'), 'utf8'));
    }
    expect(mockLinearKeys).toEqual([]);
  });

  it('reads a key from the one site that has it, and refuses one two sites have or may have', async () => {
    const cases: [string, string | null, string, string][] = [
      ['web-3', null, 'title', 'Beta only'],
      ['MY_PROJ-7', null, 'ticket_id', 'MY_PROJ-7'],
      ['OLD-1', null, 'ticket_id', 'OPS-12'],
      ['OPS-20', BETA, 'title', 'Shared key at Beta'],
    ];
    for (const [key, site, output, value] of cases)
      expect((await read(key, usesJira(site))).get(output)).toBe(value);
    await expect(read('OPS-20', usesJira())).rejects.toThrow(
      `OPS-20 is an issue on ${ACME} and ${BETA}. Use a link to the issue instead of its key.`,
    );
    revoked.add(BETA);
    await expect(read('OPS-12', usesJira())).rejects.toThrow(
      /^OPS-12 may be an issue on more than one site\. beta\.atlassian\.net: .* Or use a link to the issue instead of its key\.$/,
    );
  });

  it('names the site to reconnect, and one that is not connected', async () => {
    revoked.add(BETA);
    const text = await failure(read(link(BETA, 'WEB-3')));
    expect(text).toContain(BETA);
    expect(text).toContain(RECONNECT);
    expect((await read(link(ACME, 'OPS-20'))).get('title')).toBe(
      'Shared key at Acme',
    );
    requests.length = 0;
    expect(
      await failure(read(link('other.atlassian.net', 'OPS-12'))),
    ).toContain(NOT_CONNECTED);
    const none = { INPUT_TICKET_ID: link(ACME, 'OPS-12') };
    expect(await failure(step(runReadTicketAction, none))).toContain(
      "Jira issues can't be read because this run has no Jira connection",
    );
    expect(requests).toEqual([]);
    expect(mockLinearKeys).toEqual([]);
  });

  it('reads a key from whichever of Linear and Jira has its project, unless one that may have it cannot say', async () => {
    expect((await read('CAN-6215')).get('provider')).toBe('linear');
    expect((await read('WEB-3')).get('provider')).toBe('jira');
    await expect(read('NONE-1')).rejects.toThrow(
      'NONE-1 could be a ticket in Linear or Jira. Use a link to the ticket instead of its id.',
    );
    revoked.add(BETA);
    const text = await failure(read('CAN-6215'));
    expect(text).toContain('CAN-6215 could be a ticket in Linear or Jira.');
    expect(text).toContain(`${RECONNECT} Use a link`);
  });

  it('finds linked issues at each site and keys at the site that has them, beside Linear', async () => {
    const all = await find(
      'can-6215-hosted',
      `[OPS-20](${link(ACME, 'OPS-20')}) and ${link(BETA, 'OPS-20')}, then WEB-3 and my_proj-7`,
      { INPUT_MAX_TICKETS: '5' },
    );
    expect(all.get('providers_json')).toBe('["linear","jira"]');
    expect(all.context).toMatchObject({
      tickets: [
        { provider: 'linear', ticket_id: 'CAN-6215' },
        { provider: 'jira', title: 'Shared key at Acme' },
        { provider: 'jira', title: 'Shared key at Beta' },
        { provider: 'jira', ticket_id: 'WEB-3' },
        { provider: 'jira', ticket_id: 'MY_PROJ-7' },
      ],
      missingTicketIds: [],
      ticketFetchErrors: [],
    });
    const oneSite = await find(
      'fix',
      `OPS-20, WEB-9 and ${link(BETA, 'WEB-3')}`,
      usesJira(ACME),
    );
    expect(oneSite.context).toMatchObject({
      trackers: [{ provider: 'jira', keyPrefixes: ['MY_PROJ', 'OPS'] }],
      tickets: [
        { provider: 'jira', title: 'Shared key at Acme' },
        { provider: 'jira', title: 'Beta only' },
      ],
      invalidTicketCandidates: [{ id: 'WEB-9', reason: 'invalid_prefix' }],
    });
  });

  it('finds what one site has when the other has to be reconnected, and says which', async () => {
    revoked.add(BETA);
    const { context, text } = await find(
      'fix',
      `${link(ACME, 'OPS-12')} and ${link(BETA, 'OPS-20')}`,
    );
    expect(context).toMatchObject({
      tickets: [{ provider: 'jira', ticket_id: 'OPS-12' }],
      ticketFetchErrors: [{ provider: 'jira', ticket_id: 'OPS-20' }],
    });
    expect(text).toContain(BETA);
    expect(text).toContain(RECONNECT);
  });

  it('checks a link against its own site only, and doesn’t count one to a site that is not connected', async () => {
    revoked.add(BETA);
    const own = await find('ops-20-fix', link(ACME, 'OPS-12'), usesJira(ACME));
    expect(own.context).toMatchObject({
      trackers: [{ keyPrefixesFetched: true, keyPrefixesError: null }],
      ticketFetchErrors: [],
    });
    const wrong = await find('fix', link(ACME, 'WEB-3'));
    expect(wrong.context).toMatchObject({
      tickets: [],
      invalidTicketCandidates: [{ id: 'WEB-3', reason: 'invalid_prefix' }],
    });
    const other = link('other.atlassian.net', 'OPS-20');
    const key = await find('ops-20-fix', other, usesJira(ACME));
    expect(key.context).toMatchObject({
      tickets: [{ title: 'Shared key at Acme' }],
      ticketFetchErrors: [{ ticket_id: 'OPS-20', error: NOT_CONNECTED }],
    });
    const mixed = `${other} then ${link(ACME, 'OPS-12')}`;
    const limited = await find('fix', mixed, {
      ...usesJira(ACME),
      INPUT_MAX_TICKETS: '1',
    });
    expect(limited.get('ticket_count')).toBe('1');
    expect(limited.context).toMatchObject({
      detectedTicketIds: ['OPS-12'],
      tickets: [{ ticket_id: 'OPS-12' }],
      invalidTicketCandidates: [],
      missingTicketIds: [],
      truncated: false,
      ticketFetchErrors: [
        { provider: 'jira', ticket_id: 'OPS-20', error: NOT_CONNECTED },
      ],
    });
    const beside = await find('fix', mixed);
    expect(beside.get('key_prefixes_fetched')).toBe('true');
    expect(askedBeta()).toEqual([]);
  });

  it('reads Linear alone, and asks Jira nothing, in a run without a Jira connection', async () => {
    const found = await find(
      'can-6215-hosted',
      `Follows ${link(ACME, 'OPS-12')}`,
      { [brandEnvName('JIRA_API_KEY')]: '' },
    );
    expect(found.get('providers_json')).toBe('["linear"]');
    expect(found.context).toMatchObject({
      trackers: [{ provider: 'linear' }],
      tickets: [{ ticket_id: 'CAN-6215' }],
      invalidTicketCandidates: [{ id: 'OPS-12', reason: 'invalid_prefix' }],
    });
    expect(requests).toEqual([]);
  });
});

it('hands out hosted secrets once, only for the exact run and set, and only in time', async () => {
  let now = 0;
  const open = (
    grant: typeof secrets = secrets,
  ): ActivationExecutionSecretSource =>
    createActivationExecutionSecretSource(grant, { now: () => now });
  const refused = (
    attempt: Promise<unknown>,
    code = 'notGranted',
  ): Promise<void> =>
    expect(attempt).rejects.toMatchObject({
      payload: { code: `worker.executionSecret.${code}` },
    });

  const once = open();
  await refused(redeem(once, { ...START, key: 'run-2' }));
  expect(await redeem(once)).toEqual({
    env: { ACME_TOKEN: TOKEN, [LINEAR_ENV]: LINEAR_KEY },
  });
  await refused(redeem(once));

  const narrowed = open();
  await refused(redeem(narrowed, START, BINDINGS.slice(0, 1)));
  await refused(redeem(narrowed));

  const disposed = open();
  disposed.dispose();
  await refused(redeem(disposed));

  const late = open();
  now = 60_000;
  await refused(redeem(late));
  await refused(redeem(open(null)), 'unavailable');
});
