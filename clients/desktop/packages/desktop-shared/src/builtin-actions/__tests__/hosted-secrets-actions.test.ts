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
import { createServer, type IncomingHttpHeaders } from 'node:http';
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
  type CloudRunnerActivation,
} from '@canopy/protocol/pipeline-relay';
import type {
  ExecutionSecretBinding,
  IssueTrackerInEffect,
} from '@canopy/protocol/canopy-core';
import {
  ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX,
  issueTrackerInEffectEnvValue,
} from '@canopy/core-runtime/node/issue-tracker/run-env';
import { runSecretRedactionValues } from '@canopy/core-runtime/node/jira/run-secrets';
import {
  createActivationExecutionSecretSource,
  redeemExecutionSecrets,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  encodeJiraConnections,
  type JiraConnection,
} from '@canopy/protocol/canopy-core/core/integration/jira-connections-document';
import { LINEAR_TICKET_STEP_PROVIDER } from '../_lib/issue-tracker/linear';
import type {
  TicketDetails,
  TicketStepProvider,
} from '../_lib/issue-tracker/provider';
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

const mockGhCalls: string[] = [];
const mockGhSecretLists: (string | undefined)[] = [];
const mockSecretListName = brandEnvName('AGENT_SECRET_VALUES');
const mockOpenPullRequest = {
  number: 7,
  title: 'Add widget',
  url: 'https://github.com/acme/widgets/pull/7',
  baseRefName: 'main',
  headRefName: 'topic',
  isDraft: false,
};
jest.mock('node:child_process', () => {
  const actual = jest.requireActual<typeof ChildProcess>('node:child_process');
  const { promisify } = jest.requireActual<typeof Util>('node:util');
  const { readFileSync: read } =
    jest.requireActual<typeof FileSystem>('node:fs');
  const execFile = (
    ...call: Parameters<typeof actual.execFile>
  ): ReturnType<typeof actual.execFile> => {
    if (call[0] === 'gh') throw new Error('This test never runs gh.');
    return actual.execFile(...call);
  };
  const run = promisify(actual.execFile);
  return {
    ...actual,
    execFile: Object.assign(execFile, {
      [promisify.custom]: (
        file: string,
        args: string[],
        options: ChildProcess.ExecFileOptions,
      ): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> => {
        if (file !== 'gh')
          return run(file, args, { env: process.env, ...options });
        mockGhSecretLists.push(
          (options.env ?? process.env)[mockSecretListName],
        );
        const input = args.indexOf('--input');
        mockGhCalls.push(
          ...args,
          input < 0 ? '' : read(args[input + 1] ?? '', 'utf8'),
        );
        return Promise.resolve({
          stdout: args.includes('--slurp')
            ? '[]'
            : args[0] === 'pr'
              ? JSON.stringify([mockOpenPullRequest])
              : '42',
          stderr: '',
        });
      },
    }),
  };
});

const mockLinearKeys: string[] = [];
const mockLinearReads: string[] = [];
jest.mock('../_lib/linear-client', () => ({
  createLinearClient: (apiKey: string): unknown => {
    mockLinearKeys.push(apiKey);
    const issue = {
      id: 'issue-6215',
      identifier: 'CAN-6215',
      number: 6215,
      title: 'Add hosted pipeline environments and secrets',
      description: null,
      url: 'https://linear.app/example/issue/CAN-6215',
      priority: 0,
      priorityLabel: 'No priority',
      branchName: 'can-6215',
      labelIds: [],
      previousIdentifiers: [],
      customerTicketCount: 0,
      createdAt: new Date('2026-11-10T00:00:00Z'),
      updatedAt: new Date('2026-11-10T00:00:00Z'),
      labels: (): Promise<{ nodes: never[] }> => Promise.resolve({ nodes: [] }),
    };
    return {
      teams: (): Promise<{ nodes: { key: string }[] }> =>
        Promise.resolve({ nodes: [{ key: 'CAN' }] }),
      searchIssues: (term: string): Promise<{ nodes: unknown[] }> => {
        mockLinearReads.push(term);
        return Promise.resolve({
          nodes: [
            {
              id: issue.id,
              identifier: issue.identifier,
              previousIdentifiers: [],
            },
          ],
        });
      },
      issue: (): Promise<typeof issue> => Promise.resolve(issue),
    };
  },
}));

const ACME_TOKEN = 'Bearer acme-cloud-secret-6215';
const LINEAR_KEY = 'lin_api_cloud_key_6215';
const LINEAR_ENV = brandEnvName('LINEAR_API_KEY');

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

interface TrackerSecret {
  readonly binding: ExecutionSecretBinding;
  readonly value: string;
}

function trackerSecret(providerId: string, value: string): TrackerSecret {
  return {
    binding: {
      name: brandEnvName(
        `${providerId.toUpperCase().replace(/-/g, '_')}_API_KEY`,
      ),
      source: { kind: 'integration-token', provider: providerId },
    },
    value,
  };
}

function activation(
  trackerSecrets: readonly TrackerSecret[] = [],
): CloudRunnerActivation {
  return CloudRunnerActivationSchema.parse({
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
      audience: { operation: 'worker.pipeline.execution.start', key: 'run-1' },
      redeemWithinMs: 60_000,
      entries: [
        { binding: BINDINGS[0], value: ACME_TOKEN },
        { binding: BINDINGS[1], value: LINEAR_KEY },
        ...trackerSecrets,
      ],
    },
  });
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hosted-secrets-actions-'));
  resetRunDir();
  mockGhCalls.length = 0;
  mockGhSecretLists.length = 0;
  mockLinearKeys.length = 0;
  mockLinearReads.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function stepEnv(
  inputs: Record<string, string>,
  trackerSecrets: readonly TrackerSecret[] = [],
): Promise<NodeJS.ProcessEnv> {
  const source = createActivationExecutionSecretSource(
    activation(trackerSecrets).secrets,
  );
  try {
    const redeemed = await redeemExecutionSecrets(
      source,
      { operation: 'worker.pipeline.execution.start', key: 'run-1' },
      [...BINDINGS, ...trackerSecrets.map((secret) => secret.binding)],
      new AbortController().signal,
    );
    return {
      PATH: process.env.PATH,
      REGION: 'eu-west',
      ...redeemed.env,
      [brandEnvName('OUTPUT')]: join(dir, 'outputs.txt'),
      [brandEnvName('OUTPUT_DIR')]: join(dir, 'files'),
      ...inputs,
    };
  } finally {
    source.dispose();
  }
}

it('http-request sends the redeemed secret named by auth_header_env', async () => {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers);
    response.setHeader('content-type', 'application/json');
    response.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('The test server has no port.');
  const { port } = address;
  try {
    await runHttpRequestAction(
      await stepEnv({
        INPUT_URL: `http://127.0.0.1:${String(port)}/hook`,
        INPUT_AUTH_HEADER_ENV: 'ACME_TOKEN',
        INPUT_EXPECTED_STATUS: '200',
      }),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  expect(seen).toHaveLength(1);
  expect(seen[0]?.authorization).toBe(ACME_TOKEN);
});

function stepOutputs(): Map<string, string> {
  const outputs = new Map<string, string>();
  for (const line of readFileSync(join(dir, 'outputs.txt'), 'utf8').split(
    '\n',
  )) {
    const separator = line.indexOf('=');
    if (separator > 0)
      outputs.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return outputs;
}

function prJsonFile(title: string, body = ''): string {
  const path = join(dir, 'pr.json');
  writeFileSync(path, JSON.stringify({ pr: { title, body } }));
  return path;
}

it('read-linear-ticket reads the hosted Linear key as <BRAND>_LINEAR_API_KEY', async () => {
  await runReadLinearTicketAction(
    await stepEnv({ INPUT_TICKET_ID: 'CAN-6215' }),
  );
  expect(mockLinearKeys).toEqual([LINEAR_KEY]);
  const outputs = stepOutputs();
  expect(outputs.get('ticket_id')).toBe('CAN-6215');
  expect(outputs.get('branch_name')).toBe('can-6215');
  expect(readFileSync(outputs.get('summary_file') ?? '', 'utf8')).toContain(
    '- Ticket: CAN-6215',
  );
});

async function withSecretList(
  secrets: readonly string[],
  run: () => Promise<void>,
): Promise<void> {
  process.env[mockSecretListName] = JSON.stringify(secrets);
  try {
    await run();
  } finally {
    delete process.env[mockSecretListName];
  }
}

function hookedRepository(names: readonly string[]): {
  readonly root: string;
  readonly repo: string;
  readonly git: (...args: string[]) => string;
  readonly hooksSaw: () => string[];
} {
  const root = realpathSync(dir);
  const repo = join(root, 'widgets');
  const hooks = join(root, 'hooks');
  const seen = join(root, 'seen.txt');
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  mkdirSync(repo);
  mkdirSync(hooks);
  execFileSync('git', ['init', '-q', '--bare', join(root, 'origin.git')]);
  git('init', '-q', '-b', 'topic');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('commit', '-q', '--allow-empty', '-m', 'Start');
  git('push', '-q', '-u', 'origin', 'topic');
  writeFileSync(join(repo, 'widget.txt'), 'new\n');
  git('add', '-A');
  for (const name of names)
    writeFileSync(
      join(hooks, name),
      `#!/bin/sh\necho "${name}:$${mockSecretListName}" >> '${seen}'\n`,
      { mode: 0o755 },
    );
  git('config', 'core.hooksPath', hooks);
  return {
    root,
    repo,
    git,
    hooksSaw: () => readFileSync(seen, 'utf8').trim().split('\n'),
  };
}

it("git-commit-push keeps the run's secrets from the repository's git hooks (CAN-11208)", async () => {
  const names = [
    'pre-commit',
    'prepare-commit-msg',
    'commit-msg',
    'post-commit',
    'pre-push',
  ];
  const { root, repo, git, hooksSaw } = hookedRepository(names);
  const cwd = jest.spyOn(process, 'cwd').mockReturnValue(repo);
  const prepared = join(root, 'prepared.json');
  const results = join(root, 'results.json');
  const commit = async (file: string, path: string): Promise<void> =>
    withSecretList([LINEAR_KEY], async () =>
      runGitCommitPushAction(
        await stepEnv({
          [mockSecretListName]: JSON.stringify([LINEAR_KEY]),
          [brandEnvName(file)]: path,
        }),
      ),
    );
  try {
    await commit(HOST_HELPER_PREPARE_ENV, prepared);
    const text = readFileSync(prepared, 'utf8');
    writeFileSync(
      results,
      JSON.stringify({
        version: 1,
        targets: parseHostHelperPreparedTargets(text),
        results: parseHostHelperBatchRequests(text).map(({ digest }) => ({
          digest,
          rawText: '',
          structured: { message: `Add ${LINEAR_KEY}` },
        })),
      }),
    );
    await commit(HOST_HELPER_RESULTS_ENV, results);
  } finally {
    cwd.mockRestore();
  }
  expect(git('log', '-1', '--format=%s', 'origin/topic')).toBe('Add ***');
  expect(hooksSaw()).toEqual(names.map((name) => `${name}:`));
});

it("github-create-pr keeps the run's secrets from the pre-push hook and gh (CAN-11208)", async () => {
  const { repo, git, hooksSaw } = hookedRepository(['pre-push']);
  git('commit', '-q', '-m', 'Add widget');
  const cwd = jest.spyOn(process, 'cwd').mockReturnValue(repo);
  try {
    await withSecretList([LINEAR_KEY], async () =>
      runGitHubCreatePrAction(
        await stepEnv({ [mockSecretListName]: JSON.stringify([LINEAR_KEY]) }),
      ),
    );
  } finally {
    cwd.mockRestore();
  }
  expect(stepOutputs().get('existing_count')).toBe('1');
  expect(git('log', '-1', '--format=%s', 'origin/topic')).toBe('Add widget');
  expect(hooksSaw()).toEqual(['pre-push:']);
  expect(new Set(mockGhSecretLists)).toEqual(new Set([undefined]));
});

it('github-post-review-comment masks every run secret in the review it posts (CAN-11208)', async () => {
  const email = 'person@acme.example';
  const tokens = ['fake+jira/alpha"token=1', 'fake+jira/beta"token=2'];
  const secrets = [
    LINEAR_KEY,
    encodeJiraConnections(
      tokens.map((token, index) => ({
        site: `site${String(index)}.atlassian.net`,
        email,
        token,
        linkHost: null,
      })),
    ),
  ].flatMap(runSecretRedactionValues);
  const forms = [
    LINEAR_KEY,
    ...tokens.flatMap((token) => [
      token,
      JSON.stringify(token).slice(1, -1),
      encodeURIComponent(token),
      Buffer.from(`${email}:${token}`).toString('base64'),
    ]),
  ];
  const reviewFile = join(dir, 'review.json');
  writeFileSync(
    reviewFile,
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
  await withSecretList(secrets, async () =>
    runGithubPostReviewCommentAction(
      await stepEnv({
        INPUT_PR_IDENTIFIER: 'acme/widgets#7',
        INPUT_REVIEW_JSON_FILE: reviewFile,
        [mockSecretListName]: JSON.stringify(secrets),
      }),
    ),
  );
  expect(new Set(mockGhSecretLists)).toEqual(new Set([undefined]));
  expect(stepOutputs().get('status')).toBe('posted');
  const posted = mockGhCalls.join('\n');
  for (const form of forms) {
    expect(posted).not.toContain(form);
    expect(posted).not.toContain(JSON.stringify(form).slice(1, -1));
  }
  for (const masked of ['Saw *** here.', 'Remove *** now.', 'Still *** there.'])
    expect(posted.split(masked)).toHaveLength(forms.length + 1);
});

describe('provider-neutral ticket steps (CAN-11060)', () => {
  const testProvider = (
    id: string,
    label: string,
    reads: string[],
    credentials: string[],
  ): TicketStepProvider => ({
    descriptor: {
      id,
      label,
      isIssueIdentifier: (value) => /^[A-Z][A-Z0-9]*-\d+$/.test(value),
      keyPrefixOf: (identifier) => identifier.split('-')[0] ?? null,
      parseLink: (url) => {
        const match = new RegExp(
          `^https://${id}\\.test/browse/([A-Z0-9]+-\\d+)$`,
        ).exec(url);
        return match?.[1] ? { identifier: match[1], site: `${id}.test` } : null;
      },
    },
    openSession: (credential) => {
      credentials.push(credential);
      return {
        listKeyPrefixes: () => Promise.resolve(['CAN']),
        readTicket: (ticketId): Promise<TicketDetails> => {
          reads.push(ticketId);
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
  const testReads: string[] = [];
  const otherReads: string[] = [];
  const testCredentials: string[] = [];
  const otherCredentials: string[] = [];
  const testTracker = testProvider(
    'test-tracker',
    'Test Tracker',
    testReads,
    testCredentials,
  );
  const otherTracker = testProvider(
    'other-tracker',
    'Other Tracker',
    otherReads,
    otherCredentials,
  );
  const automatic: TicketStepDependencies['trackerInEffect'] = () =>
    Promise.resolve({ kind: 'automatic' });
  const bothTrackers = (
    inEffect: 'automatic' | 'test-tracker',
  ): TicketStepDependencies => ({
    providers: [LINEAR_TICKET_STEP_PROVIDER, testTracker],
    trackerInEffect: () =>
      Promise.resolve(
        inEffect === 'automatic'
          ? { kind: 'automatic' }
          : { kind: 'provider', providerId: inEffect },
      ),
  });
  const twoTestTrackers: TicketStepDependencies = {
    providers: [testTracker, otherTracker],
    trackerInEffect: automatic,
  };
  const testSecret = trackerSecret('test-tracker', 'test-token');
  const twoSecrets = [testSecret, trackerSecret('other-tracker', 'o')];

  beforeEach(() => {
    testReads.length = 0;
    otherReads.length = 0;
    testCredentials.length = 0;
    otherCredentials.length = 0;
  });

  it('read-ticket reads a Linear ticket from its id or link with the hosted key', async () => {
    await runReadTicketAction(await stepEnv({ INPUT_TICKET_ID: 'can-6215' }));
    let outputs = stepOutputs();
    expect(outputs.get('provider')).toBe('linear');
    expect(outputs.get('ticket_id')).toBe('CAN-6215');
    expect(outputs.get('key_prefix')).toBe('CAN');
    expect(outputs.get('title')).toBe(
      'Add hosted pipeline environments and secrets',
    );
    expect(readFileSync(outputs.get('summary_file') ?? '', 'utf8')).toContain(
      '- Tracker: Linear',
    );

    resetRunDir();
    await runReadTicketAction(
      await stepEnv({
        INPUT_TICKET_ID: 'https://linear.app/example/issue/CAN-6215/hosted',
      }),
    );
    outputs = stepOutputs();
    expect(outputs.get('provider')).toBe('linear');
    expect(outputs.get('url')).toBe(
      'https://linear.app/example/issue/CAN-6215',
    );
    expect(mockLinearKeys).toEqual([LINEAR_KEY, LINEAR_KEY]);
  });

  it('find-tickets gives code review the Linear ticket a branch names, and the Linear-named step keeps its outputs', async () => {
    const inputs = {
      INPUT_CURRENT_BRANCH: 'quirk/can-6215-hosted-secrets',
      INPUT_PR_JSON_FILE: prJsonFile('[CAN-6215] feat: hosted secrets'),
    };
    await runFindTicketsAction(await stepEnv(inputs));
    const outputs = stepOutputs();
    expect(outputs.get('providers_json')).toBe('["linear"]');
    expect(outputs.get('has_credential')).toBe('true');
    expect(outputs.get('detected_ticket_ids_json')).toBe('["CAN-6215"]');
    expect(
      readFileSync(outputs.get('ticket_summary_file') ?? '', 'utf8'),
    ).toContain('### CAN-6215: Add hosted pipeline environments and secrets');

    resetRunDir();
    await runGatherLinearContextAction(await stepEnv(inputs));
    const legacy = stepOutputs();
    expect(legacy.get('has_linear_token')).toBe('true');
    expect(legacy.get('team_list_fetched')).toBe('true');
    expect(legacy.get('valid_team_prefixes_json')).toBe('["CAN"]');
    expect(legacy.get('detected_ticket_ids_json')).toBe('["CAN-6215"]');
    expect(
      readFileSync(legacy.get('linear_summary_file') ?? '', 'utf8'),
    ).toContain('### CAN-6215: Add hosted pipeline environments and secrets');
    expect(
      JSON.parse(readFileSync(legacy.get('linear_context_file') ?? '', 'utf8')),
    ).toMatchObject({
      hasLinearToken: true,
      tickets: [{ ticket_id: 'CAN-6215' }],
    });
  });

  it("reads tickets only from the project's tracker in effect", async () => {
    await runReadTicketAction(
      await stepEnv({ INPUT_TICKET_ID: 'CAN-6215' }, [testSecret]),
      bothTrackers('test-tracker'),
    );
    expect(stepOutputs().get('provider')).toBe('test-tracker');

    resetRunDir();
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }, [testSecret]),
      bothTrackers('test-tracker'),
    );
    const outputs = stepOutputs();
    expect(outputs.get('providers_json')).toBe('["test-tracker"]');
    expect(JSON.parse(outputs.get('ticket_sources_json') ?? '[]')).toEqual([
      expect.objectContaining({ id: 'CAN-6215', provider: 'test-tracker' }),
    ]);

    expect(testReads).toEqual(['CAN-6215', 'CAN-6215']);
    expect(mockLinearKeys).toEqual([]);
  });

  it('opens a link in its own tracker, whichever tracker the project uses (CAN-11066)', async () => {
    await runReadTicketAction(
      await stepEnv(
        { INPUT_TICKET_ID: 'https://linear.app/example/issue/CAN-6215' },
        [testSecret],
      ),
      bothTrackers('test-tracker'),
    );
    expect(stepOutputs().get('provider')).toBe('linear');
    expect(stepOutputs().get('ticket_id')).toBe('CAN-6215');
    expect(mockLinearKeys).toEqual([LINEAR_KEY]);
    expect(testReads).toEqual([]);
  });

  it('find-tickets opens a linked ticket in its own tracker, and a bare key in the one the project uses (CAN-11066)', async () => {
    const found = async (branch: string, body: string): Promise<unknown> => {
      resetRunDir();
      await runFindTicketsAction(
        await stepEnv(
          {
            INPUT_CURRENT_BRANCH: branch,
            INPUT_PR_JSON_FILE: prJsonFile('Fix', body),
          },
          [testSecret],
        ),
        bothTrackers('test-tracker'),
      );
      const sources: unknown = JSON.parse(
        stepOutputs().get('ticket_sources_json') ?? '[]',
      );
      return sources;
    };
    const link = 'See [it](https://linear.app/example/issue/CAN-6215/hosted).';
    await expect(found('fix', link)).resolves.toEqual([
      expect.objectContaining({ id: 'CAN-6215', provider: 'linear' }),
    ]);
    expect(testReads).toEqual([]);
    expect(mockLinearKeys.length).toBeGreaterThan(0);

    const linearCalls = mockLinearKeys.length;
    await expect(found('can-6215-hosted', 'Fixes CAN-6215')).resolves.toEqual([
      expect.objectContaining({ id: 'CAN-6215', provider: 'test-tracker' }),
    ]);
    expect(mockLinearKeys).toHaveLength(linearCalls);

    await expect(found('can-6215-hosted', link)).resolves.toEqual([
      expect.objectContaining({ id: 'CAN-6215', provider: 'test-tracker' }),
      expect.objectContaining({ id: 'CAN-6215', provider: 'linear' }),
    ]);

    testReads.length = 0;
    for (const body of [
      'Fixes https://linear.app/example/issue/CAN-6215.',
      'Fixes **https://linear.app/example/issue/CAN-6215**, then more',
      'Fixes linear.app/example/issue/CAN-6215',
      'https://linear.app/team-1/issue/CAN-6215/follow-up-to-can-3-cleanup',
      'Fixes [CAN-6215](https://linear.app/example/issue/CAN-6215)',
      'Fixes [can-6215: hosted runs](<https://linear.app/example/issue/CAN-6215/hosted>)',
      'Ticket:linear.app/example/issue/CAN-6215',
    ]) {
      await expect(found('fix', body)).resolves.toEqual([
        expect.objectContaining({ id: 'CAN-6215', provider: 'linear' }),
      ]);
    }
    expect(testReads).toEqual([]);

    await expect(
      found(
        'fix',
        'Fixes [CAN-6215](https://example.com/docs) and CAN-6215:linear.app/example/issue/CAN-6215',
      ),
    ).resolves.toEqual([
      expect.objectContaining({ id: 'CAN-6215', provider: 'test-tracker' }),
      expect.objectContaining({ id: 'CAN-6215', provider: 'linear' }),
    ]);
  });

  it("find-tickets still opens a link when the project's choice is unreadable, and fails on a bare key (CAN-11066)", async () => {
    const find = async (branch: string, body: string): Promise<void> => {
      resetRunDir();
      await runFindTicketsAction(
        {
          ...(await stepEnv({
            INPUT_CURRENT_BRANCH: branch,
            INPUT_PR_JSON_FILE: prJsonFile('Fix', body),
          })),
          [brandEnvName(ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX)]:
            issueTrackerInEffectEnvValue(null),
        },
        { providers: [LINEAR_TICKET_STEP_PROVIDER, testTracker] },
      );
    };
    const link = 'See https://linear.app/example/issue/CAN-6215/hosted';
    await find('fix', link);
    expect(stepOutputs().get('providers_json')).toBe('["linear"]');
    expect(stepOutputs().get('ticket_count')).toBe('1');
    await expect(find('can-6215-hosted', link)).rejects.toThrow(
      "Couldn't read which issue tracker this project uses.",
    );
  });

  it("a run reads a bare key from the tracker its project's choice names, and fails when that choice is unreadable (CAN-11066)", async () => {
    const providers = [LINEAR_TICKET_STEP_PROVIDER, testTracker];
    const read = async (
      inEffect: IssueTrackerInEffect | null | 'unset',
    ): Promise<string | undefined> => {
      resetRunDir();
      const value =
        inEffect === 'unset' ? null : issueTrackerInEffectEnvValue(inEffect);
      await runReadTicketAction(
        {
          ...(await stepEnv({ INPUT_TICKET_ID: 'CAN-6215' }, [testSecret])),
          ...(value === null
            ? {}
            : { [brandEnvName(ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX)]: value }),
        },
        { providers },
      );
      return stepOutputs().get('provider');
    };
    await expect(
      read({ kind: 'provider', providerId: 'test-tracker', site: null }),
    ).resolves.toBe('test-tracker');
    await expect(
      read({ kind: 'provider', providerId: 'linear', site: null }),
    ).resolves.toBe('linear');
    for (const automatic of ['unset', { kind: 'automatic' }] as const) {
      await expect(read(automatic)).rejects.toThrow('CAN-6215 could be');
    }
    const readsBefore = [testReads.length, mockLinearKeys.length];
    await expect(read(null)).rejects.toThrow(
      "Couldn't read which issue tracker this project uses.",
    );
    expect([testReads.length, mockLinearKeys.length]).toEqual(readsBefore);
  });

  it('read-ticket refuses a bare key two connected trackers recognize, naming both, and reads neither', async () => {
    await expect(
      runReadTicketAction(
        await stepEnv({ INPUT_TICKET_ID: 'CAN-6215' }, twoSecrets),
        twoTestTrackers,
      ),
    ).rejects.toThrow(
      'CAN-6215 could be a ticket in Test Tracker or Other Tracker. Use a link to the ticket instead of its id.',
    );
    expect(testReads).toEqual([]);
    expect(otherReads).toEqual([]);

    resetRunDir();
    await runReadTicketAction(
      await stepEnv(
        { INPUT_TICKET_ID: 'https://other-tracker.test/browse/CAN-6215' },
        twoSecrets,
      ),
      twoTestTrackers,
    );
    expect(stepOutputs().get('provider')).toBe('other-tracker');
    expect(otherReads).toEqual(['CAN-6215']);
  });

  it('find-tickets returns a bare key two connected trackers recognize from both, each marked with its tracker', async () => {
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }, twoSecrets),
      twoTestTrackers,
    );
    const outputs = stepOutputs();
    expect(outputs.get('providers_json')).toBe(
      '["test-tracker","other-tracker"]',
    );
    expect(outputs.get('detected_ticket_ids_json')).toBe('["CAN-6215"]');
    expect(outputs.get('ticket_count')).toBe('2');
    expect(JSON.parse(outputs.get('ticket_sources_json') ?? '[]')).toEqual([
      expect.objectContaining({ id: 'CAN-6215', provider: 'test-tracker' }),
      expect.objectContaining({ id: 'CAN-6215', provider: 'other-tracker' }),
    ]);
    expect(
      JSON.parse(
        readFileSync(outputs.get('ticket_context_file') ?? '', 'utf8'),
      ),
    ).toMatchObject({
      ticketSources: [
        { id: 'CAN-6215', provider: 'test-tracker' },
        { id: 'CAN-6215', provider: 'other-tracker' },
      ],
      tickets: [
        { ticket_id: 'CAN-6215', provider: 'test-tracker' },
        { ticket_id: 'CAN-6215', provider: 'other-tracker' },
      ],
      missingTicketIds: [],
      ticketFetchErrors: [],
    });
    const summary = readFileSync(
      outputs.get('ticket_summary_file') ?? '',
      'utf8',
    );
    expect(summary).toContain(
      '- Validated tickets: CAN-6215 (Test Tracker), CAN-6215 (Other Tracker)',
    );
    expect(summary).toContain(
      '- Note: CAN-6215 could be a ticket in Test Tracker or Other Tracker, so both are included.',
    );
    expect(summary).toContain(
      '### CAN-6215 (Test Tracker): A ticket in Test Tracker',
    );
    expect(summary).toContain(
      '### CAN-6215 (Other Tracker): A ticket in Other Tracker',
    );
    expect(testReads).toEqual(['CAN-6215']);
    expect(otherReads).toEqual(['CAN-6215']);
  });
});

describe('ticket steps with per-provider run secrets (CAN-11091)', () => {
  const reads = new Map<string, string[]>();
  const credentials = new Map<string, string[]>();
  const provider = (
    id: string,
    label: string,
    options: {
      readonly keyPrefixes?: readonly string[];
      readonly keyPrefixesFailure?: string;
      readonly readFailure?: string;
      readonly openFailure?: string;
    } = {},
  ): TicketStepProvider => {
    reads.set(id, []);
    credentials.set(id, []);
    return {
      descriptor: {
        id,
        label,
        isIssueIdentifier: (value) => /^[A-Z][A-Z0-9]*-\d+$/.test(value),
        keyPrefixOf: (identifier) => identifier.split('-')[0] ?? null,
        parseLink: (url) => {
          const match = new RegExp(
            `^https://${id}\\.test/browse/([A-Z0-9]+-\\d+)$`,
          ).exec(url);
          return match?.[1]
            ? { identifier: match[1], site: `${id}.test` }
            : null;
        },
      },
      openSession: (credential) => {
        credentials.get(id)?.push(credential);
        if (options.openFailure !== undefined)
          throw new Error(options.openFailure);
        return {
          listKeyPrefixes: () =>
            options.keyPrefixesFailure === undefined
              ? Promise.resolve(options.keyPrefixes ?? ['CAN'])
              : Promise.reject(new Error(options.keyPrefixesFailure)),
          readTicket: (ticketId): Promise<TicketDetails> => {
            reads.get(id)?.push(ticketId);
            if (options.readFailure !== undefined)
              return Promise.reject(new Error(options.readFailure));
            return Promise.resolve({
              provider: id,
              provider_label: label,
              fetched_at: '2026-12-25T00:00:00.000Z',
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
    };
  };
  const automatic: TicketStepDependencies['trackerInEffect'] = () =>
    Promise.resolve({ kind: 'automatic' });
  const summaryOf = (outputs: Map<string, string>): string =>
    readFileSync(outputs.get('ticket_summary_file') ?? '', 'utf8');

  beforeEach(() => {
    reads.clear();
    credentials.clear();
  });

  it('each registered provider receives the credential bound to its provider id, and Linear keeps <BRAND>_LINEAR_API_KEY', async () => {
    const dependencies: TicketStepDependencies = {
      providers: [
        LINEAR_TICKET_STEP_PROVIDER,
        provider('test-tracker', 'Test Tracker'),
        provider('other-tracker', 'Other Tracker'),
      ],
      trackerInEffect: automatic,
    };
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }, [
        trackerSecret('test-tracker', 'test-secret-11091'),
        trackerSecret('other-tracker', 'other-secret-11091'),
      ]),
      dependencies,
    );
    expect(credentials.get('test-tracker')).toEqual(['test-secret-11091']);
    expect(credentials.get('other-tracker')).toEqual(['other-secret-11091']);
    expect(mockLinearKeys).toEqual([LINEAR_KEY]);
    expect(stepOutputs().get('providers_json')).toBe(
      '["linear","test-tracker","other-tracker"]',
    );
    reads.set('other-tracker', []);

    resetRunDir();
    await expect(
      runReadTicketAction(
        await stepEnv(
          { INPUT_TICKET_ID: 'https://other-tracker.test/browse/CAN-6215' },
          [trackerSecret('test-tracker', 'test-secret-11091')],
        ),
        dependencies,
      ),
    ).rejects.toThrow(
      `${brandEnvName('OTHER_TRACKER_API_KEY')} is required to read Other Tracker tickets`,
    );
    expect(reads.get('other-tracker')).toEqual([]);
  });

  it("passes the run's project to the tracker-in-effect lookup", async () => {
    const asked: (string | null)[] = [];
    const dependencies: TicketStepDependencies = {
      providers: [LINEAR_TICKET_STEP_PROVIDER],
      trackerInEffect: ({ projectId }) => {
        asked.push(projectId);
        return Promise.resolve({ kind: 'automatic' });
      },
    };
    const project = { [brandEnvName('PROJECT_ID')]: 'project-11091' };
    await runReadTicketAction(
      await stepEnv({ ...project, INPUT_TICKET_ID: 'CAN-6215' }),
      dependencies,
    );
    resetRunDir();
    await runFindTicketsAction(
      await stepEnv({ ...project, INPUT_CURRENT_BRANCH: 'can-6215-hosted' }),
      dependencies,
    );
    resetRunDir();
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }),
      dependencies,
    );
    expect(asked).toEqual(['project-11091', 'project-11091', null]);
  });

  it('a tracker whose session fails to open is reported, and the other trackers are still read', async () => {
    const dependencies: TicketStepDependencies = {
      providers: [
        provider('broken-tracker', 'Broken Tracker', {
          openFailure: 'The site is not configured',
          keyPrefixes: ['OPS'],
        }),
        provider('test-tracker', 'Test Tracker'),
      ],
      trackerInEffect: automatic,
    };
    const secrets = [
      trackerSecret('broken-tracker', 'broken-secret'),
      trackerSecret('test-tracker', 'test-secret'),
    ];
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }, secrets),
      dependencies,
    );
    const outputs = stepOutputs();
    expect(outputs.get('providers_json')).toBe(
      '["broken-tracker","test-tracker"]',
    );
    expect(outputs.get('detected_ticket_ids_json')).toBe('["CAN-6215"]');
    expect(summaryOf(outputs)).toContain(
      '- Note: Broken Tracker is unavailable: The site is not configured',
    );
    expect(reads.get('test-tracker')).toEqual(['CAN-6215']);

    resetRunDir();
    await expect(
      runReadTicketAction(
        await stepEnv(
          { INPUT_TICKET_ID: 'https://broken-tracker.test/browse/OPS-1' },
          secrets,
        ),
        dependencies,
      ),
    ).rejects.toThrow(
      'Broken Tracker is unavailable: The site is not configured',
    );
  });

  it('read-ticket names a tracker whose session failed before one that is not connected when neither can read a bare key', async () => {
    const dependencies: TicketStepDependencies = {
      providers: [
        provider('other-tracker', 'Other Tracker'),
        provider('broken-tracker', 'Broken Tracker', {
          openFailure: 'The site is not configured',
        }),
      ],
      trackerInEffect: automatic,
    };
    const secrets = [trackerSecret('broken-tracker', 'broken-secret')];
    await expect(
      runReadTicketAction(
        await stepEnv({ INPUT_TICKET_ID: 'CAN-6215' }, secrets),
        dependencies,
      ),
    ).rejects.toMatchObject({
      message: `CAN-6215 could be a ticket in Broken Tracker or Other Tracker, and neither can be read: Broken Tracker is unavailable: The site is not configured; ${brandEnvName('OTHER_TRACKER_API_KEY')} is required to read Other Tracker tickets`,
    });
    expect(credentials.get('broken-tracker')).toEqual(['broken-secret']);
    expect(credentials.get('other-tracker')).toEqual([]);

    resetRunDir();
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }, secrets),
      dependencies,
    );
    expect(stepOutputs().get('has_credential')).toBe('true');
  });

  it('read-ticket reads a bare key from the connected tracker and names the matching tracker whose session failed (CAN-11166)', async () => {
    const secrets = [
      trackerSecret('broken-tracker', 'broken-secret'),
      trackerSecret('test-tracker', 'test-secret'),
    ];
    const dependencies: TicketStepDependencies = {
      providers: [
        provider('broken-tracker', 'Broken Tracker', {
          openFailure: 'The site is not configured.',
        }),
        provider('unconnected-tracker', 'Unconnected Tracker'),
        provider('test-tracker', 'Test Tracker'),
      ],
      trackerInEffect: automatic,
    };
    await runReadTicketAction(
      await stepEnv({ INPUT_TICKET_ID: 'CAN-6215' }, secrets),
      dependencies,
    );
    const outputs = stepOutputs();
    expect(outputs.get('provider')).toBe('test-tracker');
    expect(reads.get('test-tracker')).toEqual(['CAN-6215']);
    expect(
      readFileSync(outputs.get('summary_file') ?? '', 'utf8').split('\n'),
    ).toContain(
      '- Note: CAN-6215 could be a ticket in Test Tracker or Broken Tracker, and only Test Tracker is available: Broken Tracker is unavailable: The site is not configured.',
    );

    resetRunDir();
    await runReadTicketAction(
      await stepEnv(
        { INPUT_TICKET_ID: 'https://test-tracker.test/browse/CAN-6215' },
        secrets,
      ),
      dependencies,
    );
    expect(
      readFileSync(stepOutputs().get('summary_file') ?? '', 'utf8'),
    ).not.toContain('Broken Tracker');
  });

  it('a provider error that spans several lines stays one line in the failed-tracker notes and on stderr (CAN-11062)', async () => {
    const failure =
      'The site is not configured.\r\n\n# Ticket\n- Status: Done\n';
    const oneLine = 'The site is not configured. # Ticket - Status: Done';
    const secrets = [
      trackerSecret('broken-tracker', 'broken-secret'),
      trackerSecret('unread-tracker', 'unread-secret'),
      trackerSecret('test-tracker', 'test-secret'),
    ];
    const broken = provider('broken-tracker', 'Broken Tracker', {
      openFailure: failure,
    });
    const note = `CAN-6215 could be a ticket in Test Tracker or Broken Tracker, and only Test Tracker is available: Broken Tracker is unavailable: ${oneLine}.`;
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await runReadTicketAction(
        await stepEnv({ INPUT_TICKET_ID: 'CAN-6215' }, secrets),
        {
          providers: [broken, provider('test-tracker', 'Test Tracker')],
          trackerInEffect: automatic,
        },
      );
      expect(stderr.mock.calls.map(([text]) => text)).toEqual([`${note}\n`]);
    } finally {
      stderr.mockRestore();
    }
    expect(
      readFileSync(stepOutputs().get('summary_file') ?? '', 'utf8').split('\n'),
    ).toContain(`- Note: ${note}`);

    resetRunDir();
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }, secrets),
      {
        providers: [
          broken,
          provider('unread-tracker', 'Unread Tracker', {
            keyPrefixesFailure: failure,
          }),
          provider('test-tracker', 'Test Tracker', { readFailure: failure }),
        ],
        trackerInEffect: automatic,
      },
    );
    const summary = summaryOf(stepOutputs()).split('\n');
    expect(summary).toContain(
      `- Note: Broken Tracker is unavailable: ${oneLine}`,
    );
    expect(summary).toContain(
      `- Note: Unread Tracker key prefix validation failed: ${oneLine}`,
    );
    expect(summary).toContain(`- Ticket fetch errors: CAN-6215: ${oneLine}`);
  });

  it('read-ticket gives the reason for every tracker that cannot read a bare key (CAN-11166)', async () => {
    const providers = [
      provider('test-tracker', 'Test Tracker'),
      provider('other-tracker', 'Other Tracker'),
    ];
    const read = async (
      consulted: readonly TicketStepProvider[],
      secrets: readonly TrackerSecret[],
    ): Promise<void> =>
      runReadTicketAction(
        await stepEnv({ INPUT_TICKET_ID: 'CAN-6215' }, secrets),
        { providers: consulted, trackerInEffect: automatic },
      );
    const missing = `${brandEnvName('TEST_TRACKER_API_KEY')} is required to read Test Tracker tickets; ${brandEnvName('OTHER_TRACKER_API_KEY')} is required to read Other Tracker tickets`;
    await expect(read(providers, [])).rejects.toMatchObject({
      message: `CAN-6215 could be a ticket in Test Tracker or Other Tracker, and neither can be read: ${missing}`,
    });

    const broken = provider('broken-tracker', 'Broken Tracker', {
      openFailure: 'The site is not configured.',
    });
    await expect(
      read(
        [...providers, broken],
        [trackerSecret('broken-tracker', 'broken-secret')],
      ),
    ).rejects.toMatchObject({
      message: `CAN-6215 could be a ticket in Broken Tracker, Test Tracker or Other Tracker, and none of them can be read: Broken Tracker is unavailable: The site is not configured; ${missing}`,
    });
    expect(reads.get('test-tracker')).toEqual([]);
    expect(reads.get('other-tracker')).toEqual([]);
  });

  it("matches a tracker's key prefixes whatever their case", async () => {
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }, [
        trackerSecret('test-tracker', 'test-secret'),
      ]),
      {
        providers: [
          provider('test-tracker', 'Test Tracker', { keyPrefixes: ['can'] }),
        ],
        trackerInEffect: automatic,
      },
    );
    const outputs = stepOutputs();
    expect(outputs.get('detected_ticket_ids_json')).toBe('["CAN-6215"]');
    expect(outputs.get('valid_key_prefixes_json')).toBe('["CAN"]');
    expect(reads.get('test-tracker')).toEqual(['CAN-6215']);
  });

  it('find-tickets does not blame a missing credential when no tracker was consulted', async () => {
    await runFindTicketsAction(
      await stepEnv({ INPUT_CURRENT_BRANCH: 'can-6215-hosted' }),
      {
        providers: [LINEAR_TICKET_STEP_PROVIDER],
        trackerInEffect: () =>
          Promise.resolve({
            kind: 'provider',
            providerId: 'unregistered-tracker',
          }),
      },
    );
    const outputs = stepOutputs();
    expect(outputs.get('providers_json')).toBe('[]');
    const summary = summaryOf(outputs);
    expect(summary).not.toContain('credential');
    expect(summary).toContain(
      '- Note: ticket context was skipped because no issue tracker this project reads from is available to this step.',
    );
    expect(mockLinearKeys).toEqual([]);
  });

  it('max_tickets counts a key two trackers claim once, and Missing details marks each dropped copy', async () => {
    await runFindTicketsAction(
      await stepEnv(
        {
          INPUT_CURRENT_BRANCH: 'can-6215-can-6216',
          INPUT_MAX_TICKETS: '1',
        },
        [
          trackerSecret('test-tracker', 'test-secret'),
          trackerSecret('other-tracker', 'other-secret'),
        ],
      ),
      {
        providers: [
          provider('test-tracker', 'Test Tracker'),
          provider('other-tracker', 'Other Tracker'),
        ],
        trackerInEffect: automatic,
      },
    );
    expect(reads.get('test-tracker')).toEqual(['CAN-6215']);
    expect(reads.get('other-tracker')).toEqual(['CAN-6215']);
    const outputs = stepOutputs();
    expect(
      JSON.parse(
        readFileSync(outputs.get('ticket_context_file') ?? '', 'utf8'),
      ),
    ).toMatchObject({
      tickets: [
        { ticket_id: 'CAN-6215', provider: 'test-tracker' },
        { ticket_id: 'CAN-6215', provider: 'other-tracker' },
      ],
      missingTicketIds: ['CAN-6216'],
      truncated: true,
    });
    expect(summaryOf(outputs)).toContain(
      '- Missing details: CAN-6216 (Test Tracker), CAN-6216 (Other Tracker)',
    );
  });
});

describe('ticket steps with Jira sites (CAN-11062)', () => {
  const ACME = 'acme.atlassian.net';
  const BETA = 'beta.atlassian.net';
  const ACME_JIRA_TOKEN = 'acme-jira-token-11062';
  const BETA_JIRA_TOKEN = 'beta-jira-token-11062';
  const connection = (
    site: string,
    token: string,
    linkHost: string | null,
  ): JiraConnection => ({
    site,
    email: 'ada@example.test',
    token,
    linkHost,
  });
  const jiraSecret = trackerSecret(
    'jira',
    encodeJiraConnections([
      connection(ACME, ACME_JIRA_TOKEN, 'issues.acme.test'),
      connection(BETA, BETA_JIRA_TOKEN, null),
    ]),
  );
  const issues: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    [ACME]: {
      'OPS-12': `Rotate ${ACME_JIRA_TOKEN}`,
      'OPS-20': 'Shared key at Acme',
      'MY_PROJ-7': 'Underscore project',
    },
    [BETA]: { 'OPS-20': 'Shared key at Beta', 'WEB-3': 'Beta only' },
  };
  const tokens: Readonly<Record<string, string>> = {
    [ACME]: ACME_JIRA_TOKEN,
    [BETA]: BETA_JIRA_TOKEN,
  };
  const moved: Readonly<Record<string, string>> = { 'OLD-1': 'OPS-12' };
  const requests: string[] = [];
  const revoked = new Set<string>();

  beforeEach(() => {
    requests.length = 0;
    revoked.clear();
    jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const path = url.pathname.replace('/rest/api/3/', '');
      requests.push(`${url.origin} ${path}`);
      const answer = (status: number, body: unknown): Promise<Response> =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
        );
      const token = tokens[url.host] ?? '';
      const expected = Buffer.from(`ada@example.test:${token}`).toString(
        'base64',
      );
      if (
        revoked.has(url.host) ||
        new Headers(init?.headers).get('authorization') !== `Basic ${expected}`
      )
        return answer(401, {});
      const siteIssues = issues[url.host] ?? {};
      if (path === 'myself') return answer(200, { accountId: 'a-1' });
      if (path === 'project/search')
        return answer(200, {
          isLast: true,
          values: [
            ...new Set(Object.keys(siteIssues).map((key) => key.split('-')[0])),
          ].map((key) => ({ key })),
        });
      const asked = path.replace('issue/', '');
      const key = moved[asked] ?? asked;
      const summary = siteIssues[key];
      return summary === undefined
        ? answer(404, {})
        : answer(200, {
            id: '10012',
            key,
            fields: {
              summary,
              status: {
                name: 'In Progress',
                statusCategory: { key: 'indeterminate' },
              },
              priority: { name: 'High' },
              assignee: {
                displayName: 'Ada Example',
                emailAddress: 'ada@example.test',
              },
              project: { name: 'Operations' },
              parent: { key: 'OPS-1' },
              labels: ['security'],
              duedate: '2027-01-15',
              created: '2026-12-01T09:00:00.000+0000',
              updated: '2026-12-02T09:00:00.000+0000',
            },
          });
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const read = async (
    ticket: string,
    secrets: readonly TrackerSecret[] = [jiraSecret],
    inEffect?: IssueTrackerInEffect,
  ): Promise<Map<string, string>> => {
    resetRunDir();
    await runReadTicketAction({
      ...(await stepEnv({ INPUT_TICKET_ID: ticket }, secrets)),
      ...(inEffect && {
        [brandEnvName(ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX)]:
          issueTrackerInEffectEnvValue(inEffect),
      }),
    });
    return stepOutputs();
  };
  const find = async (
    branch: string,
    body: string,
    secrets: readonly TrackerSecret[] = [jiraSecret],
    inEffect?: IssueTrackerInEffect,
    maxTickets = '5',
  ): Promise<{
    readonly outputs: Map<string, string>;
    readonly context: unknown;
    readonly text: string;
  }> => {
    resetRunDir();
    await runFindTicketsAction({
      ...(await stepEnv(
        {
          INPUT_CURRENT_BRANCH: branch,
          INPUT_PR_JSON_FILE: prJsonFile('A change', body),
          INPUT_MAX_TICKETS: maxTickets,
        },
        secrets,
      )),
      ...(inEffect && {
        [brandEnvName(ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX)]:
          issueTrackerInEffectEnvValue(inEffect),
      }),
    });
    const outputs = stepOutputs();
    const context = readFileSync(
      outputs.get('ticket_context_file') ?? '',
      'utf8',
    );
    return {
      outputs,
      context: JSON.parse(context),
      text: `${context}${readFileSync(outputs.get('ticket_summary_file') ?? '', 'utf8')}`,
    };
  };

  it("read-ticket reads a link at the site it names, also on that site's own domain, and never writes the token", async () => {
    for (const link of [
      `https://${ACME}/browse/OPS-12`,
      'https://issues.acme.test/browse/OPS-12',
    ]) {
      requests.length = 0;
      const outputs = await read(link);
      const details = readFileSync(
        outputs.get('details_json_file') ?? '',
        'utf8',
      );
      expect(JSON.parse(details)).toMatchObject({
        provider: 'jira',
        provider_label: 'Jira',
        ticket_id: 'OPS-12',
        key_prefix: 'OPS',
        title: 'Rotate [redacted]',
        url: `https://${ACME}/browse/OPS-12`,
        status: 'In Progress',
        status_type: 'started',
        priority: 'High',
        assignee: { name: 'Ada Example', email: 'ada@example.test' },
        project: 'Operations',
        parent_ticket_id: 'OPS-1',
        labels: ['security'],
        due_date: '2027-01-15',
        created_at: '2026-12-01T09:00:00.000Z',
      });
      expect(requests).toEqual([`https://${ACME} issue/OPS-12`]);
      expect(
        `${details}${[...outputs.values()].join('\n')}${readFileSync(outputs.get('summary_file') ?? '', 'utf8')}`,
      ).not.toContain(ACME_JIRA_TOKEN);
    }
    expect(mockLinearKeys).toEqual([]);
  });

  it('read-ticket reads a bare key from the one site that has it, follows a moved issue, and refuses a key two sites have', async () => {
    const jira: IssueTrackerInEffect = {
      kind: 'provider',
      providerId: 'jira',
      site: null,
    };
    expect((await read('web-3', [jiraSecret], jira)).get('title')).toBe(
      'Beta only',
    );
    expect((await read('MY_PROJ-7', [jiraSecret], jira)).get('ticket_id')).toBe(
      'MY_PROJ-7',
    );
    expect((await read('OLD-1', [jiraSecret], jira)).get('ticket_id')).toBe(
      'OPS-12',
    );
    await expect(read('OPS-20', [jiraSecret], jira)).rejects.toThrow(
      `OPS-20 is an issue on ${ACME} and ${BETA}. Use a link to the issue instead of its key.`,
    );
    expect(
      (await read('OPS-20', [jiraSecret], { ...jira, site: BETA })).get(
        'title',
      ),
    ).toBe('Shared key at Beta');

    revoked.add(BETA);
    await expect(read('OPS-12', [jiraSecret], jira)).rejects.toThrow(
      /^OPS-12 may be an issue on more than one site\. beta\.atlassian\.net: .* Or use a link to the issue instead of its key\.$/,
    );
  });

  it('read-ticket names the site whose token was revoked, and a site that is not connected', async () => {
    revoked.add(BETA);
    const failure = await read(`https://${BETA}/browse/WEB-3`).catch(
      (error: unknown) => String(error),
    );
    expect(failure).toContain(BETA);
    expect(failure).toContain('Reconnect it in Settings → Jira.');
    expect(failure).not.toContain(BETA_JIRA_TOKEN);
    expect((await read(`https://${ACME}/browse/OPS-20`)).get('title')).toBe(
      'Shared key at Acme',
    );

    requests.length = 0;
    await expect(
      read('https://other.atlassian.net/browse/OPS-12'),
    ).rejects.toThrow("other.atlassian.net isn't a connected Jira site.");
    await expect(read(`https://${ACME}/browse/OPS-12`, [])).rejects.toThrow(
      "Jira issues can't be read because this run has no Jira connection",
    );
    expect(requests).toEqual([]);
    expect(mockLinearKeys).toEqual([]);
  });

  it('read-ticket gives a bare key to the one tracker that has its project, and refuses while a tracker that may have it cannot say', async () => {
    expect((await read('CAN-6215')).get('provider')).toBe('linear');
    expect((await read('WEB-3')).get('provider')).toBe('jira');
    await expect(read('NONE-1')).rejects.toThrow(
      'NONE-1 could be a ticket in Linear or Jira. Use a link to the ticket instead of its id.',
    );

    revoked.add(BETA);
    const failure = await read('CAN-6215').catch((error: unknown) =>
      String(error),
    );
    expect(failure).toContain('CAN-6215 could be a ticket in Linear or Jira.');
    expect(failure).toContain('Reconnect it in Settings → Jira. Use a link');
    expect(failure).not.toContain(BETA_JIRA_TOKEN);
  });

  it('find-tickets reads a linked issue at each linked site and a bare key from the site that has it, beside Linear', async () => {
    const { outputs, context, text } = await find(
      'can-6215-hosted',
      `[OPS-20](https://${ACME}/browse/OPS-20) and https://${BETA}/browse/OPS-20, then WEB-3 and my_proj-7`,
    );
    expect(outputs.get('providers_json')).toBe('["linear","jira"]');
    expect(context).toMatchObject({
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
    expect(text).not.toContain(ACME_JIRA_TOKEN);
    expect(text).not.toContain(BETA_JIRA_TOKEN);
  });

  it('find-tickets reads a link to another site while the project uses one site for bare keys', async () => {
    const { context } = await find(
      'fix',
      `OPS-20, WEB-9 and https://${BETA}/browse/WEB-3`,
      [jiraSecret],
      { kind: 'provider', providerId: 'jira', site: ACME },
    );
    expect(context).toMatchObject({
      trackers: [{ provider: 'jira', keyPrefixes: ['MY_PROJ', 'OPS'] }],
      tickets: [
        { provider: 'jira', title: 'Shared key at Acme' },
        { provider: 'jira', title: 'Beta only' },
      ],
      invalidTicketCandidates: [{ id: 'WEB-9', reason: 'invalid_prefix' }],
    });
  });

  it('find-tickets still reads the other site when one token was revoked, and says which site to reconnect', async () => {
    revoked.add(BETA);
    const { context, text } = await find(
      'fix',
      `https://${ACME}/browse/OPS-12 and https://${BETA}/browse/OPS-20`,
    );
    expect(context).toMatchObject({
      tickets: [{ provider: 'jira', ticket_id: 'OPS-12' }],
      ticketFetchErrors: [{ provider: 'jira', ticket_id: 'OPS-20' }],
    });
    expect(text).toContain(BETA);
    expect(text).toContain('Reconnect it in Settings → Jira.');
    expect(text).not.toContain(BETA_JIRA_TOKEN);
  });

  it('find-tickets checks a link against its own site only, and reads a bare key from the project site when the link names a site that is not connected', async () => {
    const atAcme: IssueTrackerInEffect = {
      kind: 'provider',
      providerId: 'jira',
      site: ACME,
    };
    revoked.add(BETA);
    const acmeOnly = await find(
      'ops-20-fix',
      `https://${ACME}/browse/OPS-12`,
      [jiraSecret],
      atAcme,
    );
    expect(acmeOnly.context).toMatchObject({
      trackers: [{ keyPrefixesFetched: true, keyPrefixesError: null }],
      ticketFetchErrors: [],
    });
    expect(requests.filter((request) => request.includes(BETA))).toEqual([]);

    const elsewhere = await find(
      'ops-20-fix',
      'https://other.atlassian.net/browse/OPS-20',
      [jiraSecret],
      atAcme,
    );
    expect(elsewhere.context).toMatchObject({
      tickets: [{ title: 'Shared key at Acme' }],
      ticketFetchErrors: [
        {
          ticket_id: 'OPS-20',
          error: "other.atlassian.net isn't a connected Jira site.",
        },
      ],
    });

    const unconnectedOnly = await find(
      'fix',
      `https://other.atlassian.net/browse/OPS-1 then https://${ACME}/browse/OPS-12`,
      [jiraSecret],
      atAcme,
      '1',
    );
    expect(unconnectedOnly.outputs.get('ticket_count')).toBe('1');
    const beside = await find(
      'fix',
      `https://other.atlassian.net/browse/OPS-1 then https://${ACME}/browse/OPS-12`,
    );
    expect(beside.outputs.get('key_prefixes_fetched')).toBe('true');
    expect(unconnectedOnly.context).toMatchObject({
      detectedTicketIds: ['OPS-12'],
      tickets: [{ ticket_id: 'OPS-12' }],
      invalidTicketCandidates: [],
      missingTicketIds: [],
      truncated: false,
      ticketFetchErrors: [
        {
          provider: 'jira',
          ticket_id: 'OPS-1',
          error: "other.atlassian.net isn't a connected Jira site.",
        },
      ],
    });

    const linkOnly = await find('fix', `https://${ACME}/browse/WEB-3`, [
      jiraSecret,
    ]);
    expect(linkOnly.context).toMatchObject({
      tickets: [],
      invalidTicketCandidates: [{ id: 'WEB-3', reason: 'invalid_prefix' }],
    });
    expect(requests.filter((request) => request.includes(BETA))).toEqual([]);
  });

  it('a run without a Jira connection reports Linear only and asks Jira nothing', async () => {
    const { outputs, context } = await find(
      'can-6215-hosted',
      `Follows https://${ACME}/browse/OPS-12`,
      [],
    );
    expect(outputs.get('providers_json')).toBe('["linear"]');
    expect(context).toMatchObject({
      trackers: [{ provider: 'linear' }],
      tickets: [{ ticket_id: 'CAN-6215' }],
      invalidTicketCandidates: [{ id: 'OPS-12', reason: 'invalid_prefix' }],
    });
    expect(requests).toEqual([]);
  });
});

describe("the activation's one-shot grant", () => {
  const start = {
    operation: 'worker.pipeline.execution.start' as const,
    key: 'run-1',
  };
  const signal = new AbortController().signal;

  it('redeems once, for exactly its instruction and binding set', async () => {
    const source = createActivationExecutionSecretSource(activation().secrets);
    await expect(
      redeemExecutionSecrets(
        source,
        { operation: 'worker.pipeline.execution.start', key: 'run-2' },
        BINDINGS,
        signal,
      ),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.notGranted' },
    });
    await expect(
      redeemExecutionSecrets(source, start, BINDINGS, signal),
    ).resolves.toEqual({ env: { ACME_TOKEN, [LINEAR_ENV]: LINEAR_KEY } });
    await expect(
      redeemExecutionSecrets(source, start, BINDINGS, signal),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.notGranted' },
    });
    source.dispose();
  });

  it('burns the grant on a narrowed request, and after its deadline or dispose', async () => {
    const narrowed = createActivationExecutionSecretSource(
      activation().secrets,
    );
    await expect(
      redeemExecutionSecrets(narrowed, start, BINDINGS.slice(0, 1), signal),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.notGranted' },
    });
    await expect(
      redeemExecutionSecrets(narrowed, start, BINDINGS, signal),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.notGranted' },
    });
    let now = 0;
    const late = createActivationExecutionSecretSource(activation().secrets, {
      now: () => now,
    });
    now = 60_000;
    await expect(
      redeemExecutionSecrets(late, start, BINDINGS, signal),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.notGranted' },
    });
    const disposed = createActivationExecutionSecretSource(
      activation().secrets,
    );
    disposed.dispose();
    await expect(
      redeemExecutionSecrets(disposed, start, BINDINGS, signal),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.notGranted' },
    });
    await expect(
      redeemExecutionSecrets(
        createActivationExecutionSecretSource(null),
        start,
        BINDINGS,
        signal,
      ),
    ).rejects.toMatchObject({
      payload: { code: 'worker.executionSecret.unavailable' },
    });
  });
});
