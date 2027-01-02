/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as Esbuild from 'esbuild';
import { createRuntimeProfileGraph } from '@canopy/core-runtime';
import {
  CLOUD_ACCOUNT_VAULT_FAMILY,
  createDaemonCloudAccountServices,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import { gitChangeSetReadArgs } from '@canopy/core-runtime/node/git/change-set';
import {
  GitRepositoryReadError,
  type GitRepositoryRead,
} from '@canopy/core-runtime/node/git/repository-reads';
import { gitReviewFingerprintReadArgs } from '@canopy/core-runtime/node/git/review-fingerprint-reads';
import { createDaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { installPreferencesNormalizationEnvironment } from '@canopy/core-runtime/node/preferences/domain';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain/record-codec';
import { sharedRunIdempotencyKey } from '@canopy/core-runtime/node/publication/run-comment-keys';
import { TranscriptMaskingRunner } from '@canopy/core-runtime/node/transcript-masking/runner';
import { defaultToolCounts } from '@canopy/core-runtime/observability';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import { createMemoryVaultRepository } from '@canopy/core-runtime/vault/testing';
import type { ShareRunRequest } from '@canopy/desktop-shared/types';
import {
  CORE_CONFIG_TELEMETRY_SYNC_GRANTS,
  PUBLICATION_GRANTS,
  type CanopyCallerDescriptor,
  type PublicationRunShareParams,
} from '@canopy/protocol/canopy-core';
import type { AgentAuditEntry } from '@canopy/protocol/observability';
import type { SharedRunCreateRequest } from '@canopy/protocol/runs';
import { USAGE_DATA_KEYS } from '@canopy/protocol/usage-data';
import { z } from 'zod';
import {
  createDaemonSecretGuard,
  type ViewSecrets,
} from '../../../../../core-daemon/src/agent-secret-guard';
import { createDaemonPreferenceModelFacts } from '../../../../../core-daemon/src/preference-model-facts';
import { createDaemonPublicationCommentWatchModule } from '../../../../../core-daemon/src/publication-comments';
import { createDaemonRunSharePreparation } from '../../../../../core-daemon/src/publication-run-share';
import { createDaemonTelemetrySyncModule } from '../../../../../core-daemon/src/telemetry-sync/module';
import {
  FakeTerminalChat,
  overriding,
  withFlippedMain,
} from '../../terminal/__tests__/daemon-claude-terminal-chat-route-suite';

jest.setTimeout(120_000);

const ORG = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const PROJECT = 'shared-project';
const CANARY = 'made-up-canary';
const CLOUD = {
  baseUrl: 'https://cloud.example.test',
  wellKnownNamespace: 'canopy',
  apiNamespace: 'desktop-app',
};
const CALLER: CanopyCallerDescriptor = {
  principalId: 'local:user',
  clientInstanceId: 'desktop',
  authorityId: 'daemon:local',
  interfaceKind: 'desktop',
  grants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access, PUBLICATION_GRANTS.write],
};
const MARKERS: Readonly<Record<string, object | undefined>> = {
  organization: { shareScope: 'organization', organizationId: ORG },
  team: { shareScope: 'team', teamId: 'team-1' },
  private: { shareScope: 'private' },
  unshared: undefined,
};
const CHATS = [...Object.keys(MARKERS), 'unreachable'];
const NOTHING_HELD: ViewSecrets = { groups: [], files: new Set() };
const FAILING_WORKER = `
require('node:worker_threads').parentPort.on('message', () => {
  throw new RangeError('broken');
});
`;

const IngestSchema = z.object({
  workspace: z.object({
    clientLocalId: z.string(),
    worktrees: z.array(z.object({ clientLocalId: z.string() })),
  }),
});

const finishedTurn = (
  chatId: string,
  label = 'Finished turn',
): AgentAuditEntry => ({
  id: `turn-${chatId}`,
  eventType: 'worktree_chat',
  status: 'success',
  provider: 'claude',
  label,
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  projectId: PROJECT,
  worktreeId: `worktree-${chatId}`,
  chatId,
  tokens: {
    input: 1,
    output: 1,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  },
  messageCount: 1,
  assistantMessageCount: 1,
  toolUseCount: 0,
  subAgentCount: 0,
  toolCounts: defaultToolCounts(),
  hasTranscript: false,
});

const toOrganization = (chatId: string): ShareRunRequest => ({
  projectId: PROJECT,
  worktreeId: `worktree-${chatId}`,
  chatId,
  shareScope: 'organization',
  organizationId: ORG,
});

async function until(reached: () => boolean): Promise<void> {
  const giveUpAt = process.hrtime.bigint() + 30_000_000_000n;
  while (!reached() && process.hrtime.bigint() < giveUpAt)
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  expect(reached()).toBe(true);
}

function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

interface Cloud {
  readonly uploads: string[];
  readonly published: SharedRunCreateRequest[];
  readonly pages: Map<string, string>;
  readonly removals: string[];
  answerPage?: (request: SharedRunCreateRequest) => Promise<Response | null>;
}

interface StartOptions {
  readonly label?: string;
  readonly patch?: string;
  readonly repository?: { readonly path: string; readonly base: string | null };
  readonly secrets?: () => Promise<ViewSecrets | undefined>;
  readonly masking?: 'broken';
  readonly account?: Record<string, unknown>;
  readonly owner?: Record<string, unknown>;
}

interface Daemon {
  readonly instruction: (
    name: string,
    params: unknown,
    options?: { readonly metadata?: object },
  ) => Promise<unknown>;
  share(
    chatId: string,
    changes?: Partial<PublicationRunShareParams>,
    accountId?: string,
  ): Promise<unknown>;
  unshare(chatId: string): Promise<unknown>;
  stop(): Promise<void>;
}

describe('core-daemon shares a run', () => {
  let bundles: string;
  let dataRoot: string;
  let cloud: Cloud;
  const closers: (() => Promise<void>)[] = [];

  const put = (path: string, contents: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };

  beforeAll(() => {
    bundles = mkdtempSync(join(tmpdir(), 'run-share-'));
    jest.requireActual<typeof Esbuild>('esbuild').buildSync({
      entryPoints: [
        join(
          __dirname,
          '../../../../../core-daemon/src/transcript-masking-worker.ts',
        ),
      ],
      outfile: join(bundles, 'masking.cjs'),
      bundle: true,
      platform: 'node',
      target: 'node24',
      format: 'cjs',
      logLevel: 'silent',
    });
    writeFileSync(join(bundles, 'broken.cjs'), FAILING_WORKER);
  });
  beforeEach(() => {
    dataRoot = mkdtempSync(join(bundles, 'data-'));
    cloud = { uploads: [], published: [], pages: new Map(), removals: [] };
  });
  afterEach(async () => {
    jest.useRealTimers();
    for (const close of closers.splice(0)) await close();
  });
  afterAll(() => rmSync(bundles, { recursive: true, force: true }));

  const answer = async (url: string, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/telemetry/ingest')) {
      const raw = z.string().parse(init?.body);
      cloud.uploads.push(raw);
      const { workspace } = IngestSchema.parse(JSON.parse(raw));
      return Response.json({
        workspace: {
          clientLocalId: workspace.clientLocalId,
          externalId: randomUUID(),
          worktrees: workspace.worktrees.map(({ clientLocalId }) => ({
            clientLocalId,
            externalId: randomUUID(),
            turns: [],
            plans: [],
            pullRequests: [],
            pipelineRuns: [],
          })),
        },
      });
    }
    if (pathname.endsWith('/runs') && init?.method === 'POST') {
      const request = JSON.parse(
        z.string().parse(init.body),
      ) as SharedRunCreateRequest;
      cloud.published.push(request);
      const instead = await cloud.answerPage?.(request);
      if (instead) return instead;
      const key = request.clientLocalRunId;
      const externalId = cloud.pages.get(key) ?? `run-${cloud.pages.size + 1}`;
      cloud.pages.set(key, externalId);
      return Response.json({ externalId }, { status: 201 });
    }
    if (pathname.includes('/runs/') && init?.method === 'DELETE') {
      const key = pathname.split('/').pop() ?? '';
      cloud.removals.push(key);
      const externalId = cloud.pages.get(key);
      return Response.json({
        unshared: cloud.pages.delete(key),
        ...(externalId ? { externalId } : {}),
      });
    }
    return new Response(null, { status: 503 });
  };

  function saveProject(options: StartOptions): void {
    const project = {
      version: 1,
      id: PROJECT,
      name: 'Shared project',
      type: 'single-repo',
      ...options.owner,
    };
    const home = join(dataRoot, 'workspaces', PROJECT);
    put(
      join(dataRoot, 'workspaces/index.json'),
      JSON.stringify({ version: 1, workspaces: [project] }),
    );
    put(join(home, 'workspace.json'), JSON.stringify(project));
    put(
      join(home, 'worktrees.json'),
      JSON.stringify(
        CHATS.map((chatId) => ({
          uuid: `worktree-${chatId}`,
          branchName: 'topic',
        })),
      ),
    );
    const entries = CHATS.map((chatId) => finishedTurn(chatId, options.label));
    put(
      join(
        dataRoot,
        'agent-observability/audit',
        `${entries[0]?.startedAt.slice(0, 10) ?? ''}.jsonl`,
      ),
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''),
    );
  }

  const realGit = (read: GitRepositoryRead, cwd: string): Promise<string> => {
    const args = ((): string[] => {
      switch (read.kind) {
        case 'review-ref-exists':
        case 'review-merge-base':
        case 'review-patch':
          return gitReviewFingerprintReadArgs(read);
        case 'diff-name-status':
        case 'untracked-files':
          return gitChangeSetReadArgs(read);
        case 'common-dir':
          return ['rev-parse', '--git-common-dir'];
        case 'origin-url':
          return ['config', '--get', 'remote.origin.url'];
        case 'origin-head':
          return ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'];
        case 'origin-branch':
          return [
            'show-ref',
            '--verify',
            '--quiet',
            `refs/remotes/origin/${read.branch}`,
          ];
        case 'symbolic-head':
          return ['symbolic-ref', '--quiet', 'HEAD'];
        case 'branch-refs':
          return ['for-each-ref', '--format=%(refname)%09', 'refs/heads/'];
        case 'merge-base':
          return ['merge-base', '--', read.ref, 'HEAD'];
        default:
          throw new Error(`No Git read expected: ${read.kind}`);
      }
    })();
    try {
      return Promise.resolve(
        execFileSync('git', args, {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
    } catch {
      return Promise.reject(
        new GitRepositoryReadError('exit_status', { exitCode: 1 }),
      );
    }
  };

  const savedGit =
    (patch: string) =>
    (read: GitRepositoryRead): Promise<string> => {
      switch (read.kind) {
        case 'review-patch':
          return Promise.resolve(patch);
        case 'diff-name-status':
        case 'untracked-files':
          return Promise.resolve('');
        default:
          return Promise.reject(
            new GitRepositoryReadError('exit_status', { exitCode: 1 }),
          );
      }
    };

  async function startDaemon(options: StartOptions = {}): Promise<Daemon> {
    saveProject(options);
    const vault = createMemoryVaultRepository();
    const account = createDaemonCloudAccountServices({
      repository: () => Promise.resolve(vault.repository),
      writer: () => Promise.resolve(vault.writer(CLOUD_ACCOUNT_VAULT_FAMILY)),
      cloud: CLOUD,
      fetch: (input, init) =>
        answer(input instanceof Request ? input.url : input.toString(), init),
    });
    const signedInAt = new Date().toISOString();
    const signedIn = await account.authority.provision(
      {
        apiKey: 'csk-made-up',
        account: {
          id: ACCOUNT,
          name: 'Person',
          email: 'person@example.test',
          role: 'DEVELOPER',
        },
        capabilities: ['runs-crud-v1'],
        createdAt: signedInAt,
        updatedAt: signedInAt,
        ...options.account,
      },
      null,
      undefined,
      0,
    );
    expect(signedIn.kind).toBe('provisioned');
    installPreferencesNormalizationEnvironment(
      createDaemonPreferenceModelFacts({
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
      }),
    );
    const createMaskingRunner = (): TranscriptMaskingRunner =>
      new TranscriptMaskingRunner(
        join(bundles, options.masking ? 'broken.cjs' : 'masking.cjs'),
      );
    const telemetry = createDaemonTelemetrySyncModule({
      dataRoot,
      preferences: createDaemonPreferences({
        dataRoot,
        codec: DOMAIN_PREFERENCES_RECORD_CODEC,
        usageDataKeys: USAGE_DATA_KEYS,
        syncDirectory: () => Promise.resolve('unsupported'),
        ownership: STORAGE_OWNERSHIP,
        readMayRecover: () => false,
        log: { error: (message) => process.stderr.write(`${message}\n`) },
      }),
      cloudAccount: account,
      cloud: CLOUD,
      createMaskingRunner,
    });
    const { repository } = options;
    const shares = createDaemonPublicationCommentWatchModule({
      cloudAccount: account,
      cloud: CLOUD,
      dataRoot,
      os: process.platform,
      diagnostics: { append: () => Promise.resolve() } as unknown as Parameters<
        typeof createDaemonPublicationCommentWatchModule
      >[0]['diagnostics'],
      prepareShare: createDaemonRunSharePreparation({
        dataRoot,
        cloudAccount: account,
        telemetry: telemetry.forShare,
        checkout: () =>
          Promise.resolve(
            repository
              ? { path: repository.path, baseBranch: repository.base }
              : { path: dataRoot, baseBranch: null },
          ),
        git: { read: repository ? realGit : savedGit(options.patch ?? '') },
        viewSecrets:
          options.secrets ??
          ((): Promise<ViewSecrets> => Promise.resolve(NOTHING_HELD)),
        createMaskingRunner,
      }),
    });
    const graph = createRuntimeProfileGraph({
      profile: 'core',
      modules: [account.module, telemetry.module, shares],
      identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 5_000,
    });
    await graph.start();
    let stopping: Promise<void> | undefined;
    const stop = (): Promise<void> =>
      (stopping ??= (async (): Promise<void> => {
        await graph.shutdown('test');
        await account.dispose();
      })());
    closers.push(stop);
    const dispatcher: {
      instruction(
        name: string,
        params: unknown,
        options: object,
      ): Promise<unknown>;
    } = graph.dispatcher;
    const instruction: Daemon['instruction'] = (name, params, sent) =>
      dispatcher.instruction(name, params, { ...sent, caller: CALLER });
    return {
      instruction,
      share: (chatId, changes, accountId = ACCOUNT) =>
        instruction(
          'core.publication.run.share',
          {
            ...toOrganization(chatId),
            selectedOrganizationId: null,
            ...changes,
          },
          { metadata: { expectedCloudAccountId: accountId } },
        ),
      unshare: (chatId) =>
        instruction(
          'core.publication.run.unshare',
          { projectId: PROJECT, worktreeId: `worktree-${chatId}`, chatId },
          { metadata: { expectedCloudAccountId: ACCOUNT } },
        ),
      stop,
    };
  }

  interface App {
    readonly read: string[];
    readonly failed: string[];
    readonly sent: string[];
    readonly finishTurns: () => void;
  }

  async function withApp(
    daemon: Pick<Daemon, 'instruction'>,
    use: (app: App) => Promise<void>,
    flushed: () => Promise<void> = () => Promise.resolve(),
  ): Promise<void> {
    const read: string[] = [];
    const failed: string[] = [];
    const sent: string[] = [];
    let listener: ((event: unknown) => void) | undefined;
    const client = {
      instruction: (
        name: string,
        params: unknown,
        options?: object,
      ): Promise<unknown> => {
        sent.push(name);
        return daemon.instruction(name, params, options);
      },
    };
    const query = (
      operation: string,
      { scope }: { scope: { worktreeId: string } },
    ): Promise<unknown> => {
      const chatId = scope.worktreeId.replace('worktree-', '');
      read.push(chatId);
      if (operation !== 'core.chat.snapshot.get' || chatId === 'unreachable')
        return Promise.reject(new Error('The chats could not be read.'));
      const marker = MARKERS[chatId];
      const saved = marker && {
        sharedRun: { ...marker, externalId: 'run-1', sharedAt: '2026-12-24' },
      };
      return Promise.resolve({
        tabs: {
          activeTabId: chatId,
          items: [
            { chatId, kind: 'chat', title: chatId, createdAt: '', saved },
          ],
        },
        archives: [],
      });
    };
    const mocks: Record<string, Record<string, unknown>> = {
      '../../observability': {
        getObservabilityService: () => ({
          recordSessionDiagnostic: (record: { chatId: string }): void => {
            failed.push(record.chatId);
          },
          subscribe: (next: (event: unknown) => void): (() => void) => {
            listener = next;
            return () => {
              listener = undefined;
            };
          },
        }),
      },
      '../../services/telemetry-sync-service': {
        getTelemetrySyncService: () => ({ flushSessionForShare: flushed }),
      },
      '../../lib/daemon-integration-credential-seam-route': {
        runOnDaemon: (
          _keyed: boolean,
          run: (session: unknown) => Promise<unknown>,
        ) => run(client),
      },
      '../../lib/canopy-cloud-account-store': {
        readCanopyCloudAccountWithStatus: () =>
          Promise.resolve({
            status: 'ok',
            entry: { apiKey: 'csk-made-up', account: { id: ACCOUNT } },
          }),
      },
      '../../lib/workspace-context-service': {
        getWorkspaceContextService: () => ({
          getState: () => ({ context: { kind: 'personal' } }),
        }),
      },
      '../../canopy-runtime/desktop-runtime': {
        getActiveDesktopRuntimeIfAccepting: () => ({
          daemonChatStatePort: {},
          query,
        }),
      },
    };
    await withFlippedMain(
      new FakeTerminalChat(),
      () =>
        use({
          read,
          failed,
          sent,
          finishTurns: () => {
            listener?.({
              type: 'entries',
              entries: CHATS.map((chatId) => finishedTurn(chatId)),
            });
          },
        }),
      Object.fromEntries(
        Object.entries(mocks).map(([path, overrides]) => [
          path,
          overriding(path, overrides),
        ]),
      ),
    );
  }

  describe('for the app', () => {
    it('publishes the chosen chat to the chosen organization only', async () => {
      await withApp(await startDaemon(), async () => {
        const { shareRun } = await import('../../lib/shared-run-requests');
        await expect(shareRun(toOrganization('unshared'))).resolves.toEqual({
          externalId: 'run-1',
        });
        expect(cloud.published).toMatchObject([
          {
            clientChatId: 'unshared',
            shareScope: 'organization',
            organizationId: ORG,
            rollup: { turnCount: 1 },
          },
        ]);
      });
    });

    it('hides secrets with a prefixed name in the title and the diff', async () => {
      const patch = (value: string): string =>
        [
          'diff --git a/.env b/.env',
          '--- a/.env',
          '+++ b/.env',
          '@@ -1,3 +1,3 @@',
          ' HOST=db',
          `-PGPASSWORD=${value}`,
          `+DB_PASSWORD=${value}`,
          `+{"run":"NPM_TOKEN=${value} npm ci"}`,
          ' MODE=kept',
        ].join('\n');
      const daemon = await startDaemon({
        label: `Set DB_PASSWORD=${CANARY} on db`,
        patch: patch(CANARY),
      });
      await withApp(daemon, async () => {
        const { shareRun } = await import('../../lib/shared-run-requests');
        await shareRun(toOrganization('unshared'));
        expect(cloud.published).toMatchObject([
          {
            title: 'Set DB_PASSWORD=<redacted> on db',
            diff: patch('<redacted>'),
          },
        ]);
      });
    });

    it('updates only the chats core-daemon says are shared', async () => {
      await withApp(await startDaemon(), async (app) => {
        const { getSharedRunAutoUpdater } =
          await import('../shared-run-auto-updater');
        const updater = getSharedRunAutoUpdater();
        updater.start();
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        try {
          app.finishTurns();
          jest.advanceTimersByTime(10_000);
        } finally {
          jest.useRealTimers();
        }
        await until(
          () =>
            cloud.published.length === 2 &&
            app.failed.length === 1 &&
            app.read.length === CHATS.length,
        );
        updater.shutdown();
        expect([...app.read].sort()).toEqual([...CHATS].sort());
        expect(app.failed).toEqual(['unreachable']);
        expect(
          [...cloud.published].sort((left, right) =>
            left.clientChatId.localeCompare(right.clientChatId),
          ),
        ).toMatchObject([
          {
            clientChatId: 'organization',
            shareScope: 'organization',
            organizationId: ORG,
            preserveExistingOwner: true,
          },
          {
            clientChatId: 'team',
            shareScope: 'team',
            teamId: 'team-1',
            preserveExistingOwner: true,
          },
        ]);
      });
    });

    it('sends no share that was stopped before it left the app', async () => {
      const saving = gate();
      await withApp(
        await startDaemon(),
        async (app) => {
          const { shareRun, stopSharing } =
            await import('../../lib/shared-run-requests');
          const sharing = shareRun(toOrganization('unshared'));
          const refused = expect(sharing).rejects.toThrow(
            'Sharing was stopped.',
          );
          await expect(
            stopSharing(toOrganization('unshared')),
          ).resolves.toEqual({ unshared: false });
          saving.open();
          await refused;
          expect(app.sent).toEqual(['core.publication.run.unshare']);
          expect(cloud.published).toEqual([]);
        },
        () => saving.opened,
      );
    });

    it('says why a share failed as before', async () => {
      const refusals: readonly {
        readonly status: number;
        readonly error?: string;
        readonly failure: object;
      }[] = [
        {
          status: 403,
          error: 'Members of this team cannot share.',
          failure: {
            kind: 'permission',
            message: 'Members of this team cannot share.',
            commitState: 'not-committed',
          },
        },
        {
          status: 409,
          error: 'The run changed.',
          failure: { kind: 'conflict', message: 'The run changed.' },
        },
        {
          status: 502,
          failure: { kind: 'connection', commitState: 'unknown' },
        },
      ];
      const { instruction } = await startDaemon();
      for (const { status, error, failure } of refusals) {
        cloud.answerPage = (): Promise<Response> =>
          Promise.resolve(
            error
              ? Response.json({ error }, { status })
              : new Response(null, { status }),
          );
        await withApp(
          {
            instruction: (name, params, options) =>
              instruction(name, params, options).catch(
                async (caught: { payload: never }) => {
                  const { CanopyOperationError } =
                    await import('@canopy/core-runtime');
                  throw new CanopyOperationError(caught.payload);
                },
              ),
          },
          async () => {
            const { shareRun } = await import('../../lib/shared-run-requests');
            const { toShareOperationResult } =
              await import('../../sharing/share-operation-result');
            await expect(
              toShareOperationResult(() =>
                shareRun(toOrganization('unshared')),
              ),
            ).resolves.toMatchObject({ ok: false, failure });
          },
        );
      }
    });

    it('is refused clearly by an older service, and shares nothing itself', async () => {
      await withApp(
        {
          instruction: async () => {
            const { CanopyOperationError } =
              await import('@canopy/core-runtime');
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Not served.',
              retry: { kind: 'never' },
            });
          },
        },
        async (app) => {
          const { shareRun } = await import('../../lib/shared-run-requests');
          const { toShareOperationResult } =
            await import('../../sharing/share-operation-result');
          await expect(
            toShareOperationResult(() => shareRun(toOrganization('unshared'))),
          ).resolves.toMatchObject({
            ok: false,
            failure: {
              kind: 'unavailable',
              message:
                'The background service is an older version, so nothing was shared. Restart the app, then share again.',
              commitState: 'not-committed',
            },
          });
          expect(app.sent).toEqual(['core.publication.run.share']);
          expect(cloud.uploads).toEqual([]);
        },
      );
    });
  });

  it('refuses an older app before anything is uploaded', async () => {
    const daemon = await startDaemon();
    await expect(
      daemon.instruction('core.config.telemetrySync.session.ingestForShare', {
        projectId: PROJECT,
        worktreeId: 'worktree-unshared',
        chatId: 'unshared',
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { reason: 'app_outdated' },
      },
    });
    expect(cloud.uploads).toEqual([]);
  });

  it('sends nothing when the secrets cannot be hidden', async () => {
    const daemon = await startDaemon({ masking: 'broken' });
    await expect(daemon.share('unshared')).rejects.toThrow(
      'The secrets in this session could not be hidden.',
    );
    expect([cloud.uploads, cloud.published]).toEqual([[], []]);
  });

  it('sends nothing for an account that is not signed in here', async () => {
    const daemon = await startDaemon();
    await expect(
      daemon.share('unshared', {}, '33333333-3333-4333-8333-333333333333'),
    ).rejects.toThrow('The signed-in account changed while sharing.');
    expect([cloud.uploads, cloud.published]).toEqual([[], []]);
  });

  it("keeps the organization's sharing policy", async () => {
    const daemon = await startDaemon({
      owner: {
        owner: {
          type: 'organization',
          organizationId: ORG,
          projectId: ORG,
          instanceId: ORG,
          bindingGeneration: 1,
        },
      },
      account: {
        organizations: [{ id: ORG, name: 'Acme' }],
        enforcedSettings: [
          {
            organizationId: ORG,
            organizationName: 'Acme',
            policies: [
              {
                kind: 'telemetry-sync',
                scopes: {},
                prohibitedScopes: { transcripts: true },
              },
            ],
          },
        ],
      },
    });
    await expect(daemon.share('unshared')).resolves.toMatchObject({
      status: 'blocked-by-org-policy',
      organizationNames: ['Acme'],
    });
    expect([cloud.uploads, cloud.published]).toEqual([[], []]);
  });

  it('refuses an organization without a plan', async () => {
    const daemon = await startDaemon({
      account: {
        orgBillingStates: [
          {
            organizationId: ORG,
            organizationName: 'Acme',
            teamsEntitled: false,
          },
        ],
      },
    });
    await expect(daemon.share('unshared')).resolves.toMatchObject({
      status: 'blocked-by-org-billing',
      organizationNames: ['Acme'],
    });
    expect([cloud.uploads, cloud.published]).toEqual([[], []]);
  });

  it('keeps one page when a run is shared again', async () => {
    const daemon = await startDaemon();
    await Promise.all([daemon.share('unshared'), daemon.share('unshared')]);
    const key = sharedRunIdempotencyKey(
      PROJECT,
      'worktree-unshared',
      'unshared',
    );
    expect(
      cloud.published.map(({ clientLocalRunId }) => clientLocalRunId),
    ).toEqual([key, key]);
    expect(cloud.pages.size).toBe(1);
  });

  it('leaves no page behind when a share is stopped while it is sent', async () => {
    const daemon = await startDaemon();
    const sending = gate();
    cloud.answerPage = async (): Promise<null> => {
      await sending.opened;
      return null;
    };
    const sharing = daemon.share('unshared');
    const refused = expect(sharing).rejects.toThrow('Sharing was stopped.');
    await until(() => cloud.published.length === 1);
    const stopping = daemon.unshare('unshared');
    await until(() => cloud.removals.length === 1);
    sending.open();
    await refused;
    await expect(stopping).resolves.toEqual({ unshared: true });
    expect(cloud.pages.size).toBe(0);
    const registry = join(dataRoot, 'shared-run-comments.json');
    expect(
      existsSync(registry) ? readFileSync(registry, 'utf8') : '',
    ).not.toContain('run-1');
  });

  it('leaves no page behind when a stopped share gets no answer', async () => {
    const daemon = await startDaemon();
    const sending = gate();
    cloud.answerPage = async ({ clientLocalRunId }): Promise<Response> => {
      await sending.opened;
      cloud.pages.set(clientLocalRunId, 'run-1');
      return new Response(null, { status: 502 });
    };
    const failed = expect(daemon.share('unshared')).rejects.toThrow();
    await until(() => cloud.published.length === 1);
    const stopping = daemon.unshare('unshared');
    await until(() => cloud.removals.length === 1);
    sending.open();
    await failed;
    await expect(stopping).resolves.toEqual({ unshared: true });
    expect(cloud.pages.size).toBe(0);
  });

  it('registers a share after a restart when the first try failed', async () => {
    const registry = join(dataRoot, 'shared-run-comments.json');
    const waiting = join(dataRoot, 'shared-run-registrations.json');
    mkdirSync(registry);
    const first = await startDaemon();
    await expect(first.share('unshared')).resolves.toEqual({
      status: 'shared',
      externalId: 'run-1',
    });
    await until(
      () =>
        existsSync(waiting) && readFileSync(waiting, 'utf8').includes('run-1'),
    );
    await first.stop();
    rmSync(registry, { recursive: true });
    await startDaemon();
    await until(
      () =>
        existsSync(registry) &&
        readFileSync(registry, 'utf8').includes('run-1') &&
        !readFileSync(waiting, 'utf8').includes('run-1'),
    );
    expect(cloud.published).toHaveLength(1);
  });

  describe('with the changes of the worktree', () => {
    let path: string;
    const git = (...args: string[]): string =>
      execFileSync('git', args, {
        cwd: path,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    const commit = (name: string, text: string): void => {
      writeFileSync(join(path, name), text);
      git('add', '--', name);
      git('commit', '-qm', name);
    };
    const sharedDiff = async (options: StartOptions): Promise<string> => {
      const daemon = await startDaemon(options);
      await daemon.share('unshared');
      return cloud.published[0]?.diff ?? 'not published';
    };

    beforeEach(() => {
      path = realpathSync(mkdtempSync(join(bundles, 'repo-')));
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Person');
      git('config', 'user.email', 'person@example.test');
      git('config', 'commit.gpgsign', 'false');
      commit('first.txt', 'first\n');
      git('branch', 'release');
      commit('second.txt', 'second\n');
      git('checkout', '-qb', 'topic');
      commit('third.txt', 'third\n');
    });

    it.each<[string, string | null, string[]]>([
      ['the tracked branch', 'release', ['second.txt', 'third.txt']],
      ['main when no branch is tracked', null, ['third.txt']],
      ['the last commit when the tracked branch is gone', 'gone', []],
    ])('compares with %s', async (_name, base, expected) => {
      const diff = await sharedDiff({ repository: { path, base } });
      expect(
        [...diff.matchAll(/^\+\+\+ b\/(.*)$/gm)].map(([, name]) => name),
      ).toEqual(expected);
    });

    it.each<[string, () => ViewSecrets | undefined]>([
      [
        'it holds a value an agent was given',
        (): ViewSecrets => ({
          groups: [{ TOKEN: 'third-value' }],
          files: new Set(),
        }),
      ],
      [
        'it changes a secrets file',
        (): ViewSecrets => ({
          groups: [],
          files: new Set([join(path, 'third.txt')]),
        }),
      ],
      ['the saved secrets are not known', (): undefined => undefined],
    ])('leaves the diff out when %s', async (_name, secrets) => {
      commit('third.txt', 'third-value\n');
      const repository = { path, base: 'main' };
      expect(
        await sharedDiff({
          repository,
          secrets: () => Promise.resolve(secrets()),
        }),
      ).toBe('');
      expect(cloud.published).toHaveLength(1);
    });
  });

  it('knows which secrets to hide only while the app tells it or nothing is saved', async () => {
    const guard = createDaemonSecretGuard(dataRoot);
    const saved = (): Promise<boolean> => Promise.resolve(false);
    const nothing = (): Promise<boolean> => Promise.resolve(true);
    await expect(guard.viewSecrets(saved)).resolves.toBeUndefined();
    await expect(guard.viewSecrets(nothing)).resolves.toMatchObject({
      groups: [],
    });
    const snapshot = {
      epoch: randomUUID(),
      revision: 1,
      readable: true,
      values: [{ name: 'TOKEN', value: 'third-value' }],
      blocked: [],
      files: [],
    };
    guard.sync(snapshot, 'lease');
    await expect(guard.viewSecrets(saved)).resolves.toMatchObject({
      groups: [{ TOKEN: 'third-value' }],
    });
    guard.leaseEnded('lease');
    await expect(guard.viewSecrets(nothing)).resolves.toBeUndefined();
    guard.sync(
      {
        ...snapshot,
        revision: 2,
        blocked: [{ projectId: PROJECT, worktreeId: 'other' }],
      },
      'lease',
    );
    await expect(guard.viewSecrets(nothing)).resolves.toBeUndefined();
  });
});
