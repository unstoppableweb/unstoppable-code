import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as Esbuild from 'esbuild';
import { createRuntimeProfileGraph } from '@canopy/core-runtime';
import { buildAgentAuditTranscriptStorageKey } from '@canopy/core-runtime/node/audit-transcript';
import {
  CLOUD_ACCOUNT_VAULT_FAMILY,
  createDaemonCloudAccountServices,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import { trackedPlansFileUnder } from '@canopy/core-runtime/node/plans/tracked-plans-path';
import { createDaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { installPreferencesNormalizationEnvironment } from '@canopy/core-runtime/node/preferences/domain';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain/record-codec';
import { TranscriptMaskingRunner } from '@canopy/core-runtime/node/transcript-masking/runner';
import { defaultToolCounts } from '@canopy/core-runtime/observability';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import { createMemoryVaultRepository } from '@canopy/core-runtime/vault/testing';
import {
  MAX_TELEMETRY_SHARE_BODY_BYTES,
  RUN_SHARE_ID_SUFFIX,
} from '@canopy/protocol';
import {
  CORE_CONFIG_TELEMETRY_SYNC_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { AgentAuditEntry } from '@canopy/protocol/observability';
import { USAGE_DATA_KEYS } from '@canopy/protocol/usage-data';
import { z } from 'zod';
import { createDaemonPreferenceModelFacts } from '../../../../../core-daemon/src/preference-model-facts';
import {
  listTrackedPlansDetailedFromDataRoot,
  loadFinishedChatEntriesFromDataRoot,
  loadTranscriptBodyFromDataRoot,
} from '../../../../../core-daemon/src/telemetry-sync/data-root-readers';
import {
  mapAuditEntryToTurnPayload,
  mapTrackedPlanToPlanPayload,
} from '../../../../../core-daemon/src/telemetry-sync/helpers';
import {
  createDaemonTelemetrySyncModule,
  type DaemonTelemetrySyncService,
} from '../../../../../core-daemon/src/telemetry-sync/module';

const CHAT = {
  projectId: 'made-up-project',
  worktreeId: 'made-up-worktree',
  chatId: 'made-up-chat',
};
const PROJECT_NAME = 'Made-up project';
const SECRET = 'made-up-secret-value';
const KEY_LINE = 'MADEUPKEYLINE'.repeat(5);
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
  grants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
};
const RequestSchema = z.object({
  workspace: z.object({
    clientLocalId: z.string(),
    worktrees: z.array(z.object({ clientLocalId: z.string() })),
  }),
});

const WORKER_WITH_FAULTS = `
import { existsSync, writeFileSync } from 'node:fs';
import { runTranscriptMaskingWorkerThread } from '@canopy/core-runtime/node/transcript-masking/worker';
import { prepareTelemetryBody } from './telemetry-sync/helpers';
const pause = new Int32Array(new SharedArrayBuffer(4));
runTranscriptMaskingWorkerThread(({ transcript }) => {
  if (transcript.includes('fault:error')) throw new RangeError(transcript);
  if (transcript.includes('fault:crash')) process.exit(1);
  if (transcript.includes('fault:answer')) return { unmasked: transcript };
  if (transcript.includes('held')) {
    writeFileSync(__dirname + '/held', '');
    while (!existsSync(__dirname + '/released')) Atomics.wait(pause, 0, 0, 5);
  }
  return { body: prepareTelemetryBody(transcript), clipped: false };
});
`;

interface Daemon {
  readonly service: DaemonTelemetrySyncService;
  status(): Promise<unknown>;
  share(): Promise<unknown>;
}

const line = (text: string): string => JSON.stringify({ type: 'text', text });
const ordinary = (bytes: number): string =>
  `${line('made-up words '.repeat(20))}\n`.repeat(Math.ceil(bytes / 300));
const privateKey = (bytes: number): string =>
  [
    ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
    `${KEY_LINE}\n`.repeat(Math.ceil(bytes / KEY_LINE.length)),
    ['-----END', 'PRIVATE KEY-----'].join(' '),
  ].join('\n');

const nextTurnOfTheLoop = (): Promise<void> =>
  new Promise((done) => {
    setImmediate(done);
  });

async function until(reached: () => boolean): Promise<void> {
  const giveUpAt = process.hrtime.bigint() + 20_000_000_000n;
  while (!reached() && process.hrtime.bigint() < giveUpAt)
    await nextTurnOfTheLoop();
  expect(reached()).toBe(true);
}

async function answerOf<T>(call: Promise<T>): Promise<T> {
  let ended = false;
  const end = (): void => {
    ended = true;
  };
  void call.then(end, end);
  await until(() => ended);
  return call;
}

export function registerShareMaskingSuite(): void {
  describe('sharing a session masks it off the event loop of core-daemon', () => {
    let bundles: string;
    let shipped: string;
    let folder: string;
    let dataRoot: string;
    let requests: string[];
    const closers: (() => Promise<void>)[] = [];

    const put = (path: string, contents: string): void => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    };
    const isHeld = (): boolean => existsSync(join(folder, 'held'));
    const release = (): void => writeFileSync(join(folder, 'released'), '');

    function saveSession(
      transcripts: readonly string[],
      plans: readonly object[] = [],
    ): void {
      const now = Date.now();
      const days = new Map<string, string>();
      transcripts.forEach((transcript, index) => {
        const entry: AgentAuditEntry = {
          id: `turn-${index + 1}`,
          eventType: 'worktree_chat',
          status: 'success',
          provider: 'claude',
          label: `password: ${SECRET}`,
          startedAt: new Date(now - (60 - index) * 1_000).toISOString(),
          ...CHAT,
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
          hasTranscript: true,
        };
        const day = entry.startedAt.slice(0, 10);
        days.set(day, `${days.get(day) ?? ''}${JSON.stringify(entry)}\n`);
        put(
          join(
            dataRoot,
            'agent-observability/transcripts',
            day,
            `${buildAgentAuditTranscriptStorageKey(entry)}.jsonl`,
          ),
          transcript,
        );
      });
      for (const [day, entries] of days)
        put(
          join(dataRoot, 'agent-observability/audit', `${day}.jsonl`),
          entries,
        );
      put(
        trackedPlansFileUnder(dataRoot, CHAT.projectId, CHAT.worktreeId),
        JSON.stringify({ version: 1, plans }),
      );
    }

    async function startDaemon(
      createMaskingRunner?: () => TranscriptMaskingRunner,
    ): Promise<Daemon> {
      const project = {
        version: 1,
        id: CHAT.projectId,
        name: PROJECT_NAME,
        type: 'single-repo',
      };
      put(
        join(dataRoot, 'workspaces/index.json'),
        JSON.stringify({ version: 1, workspaces: [project] }),
      );
      const home = join(dataRoot, 'workspaces', CHAT.projectId);
      put(join(home, 'workspace.json'), JSON.stringify(project));
      put(
        join(home, 'worktrees.json'),
        JSON.stringify([{ uuid: CHAT.worktreeId, branchName: 'main' }]),
      );
      const vault = createMemoryVaultRepository();
      const account = createDaemonCloudAccountServices({
        repository: () => Promise.resolve(vault.repository),
        writer: () => Promise.resolve(vault.writer(CLOUD_ACCOUNT_VAULT_FAMILY)),
        cloud: CLOUD,
        fetch: (input, init) => {
          const url = input instanceof Request ? input.url : input.toString();
          if (!url.endsWith('/telemetry/ingest'))
            return Promise.resolve(new Response(null, { status: 503 }));
          const raw = z.string().parse(init?.body);
          requests.push(raw);
          const { workspace } = RequestSchema.parse(JSON.parse(raw));
          return Promise.resolve(
            Response.json({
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
            }),
          );
        },
      });
      const signedInAt = new Date().toISOString();
      const signedIn = await account.authority.provision(
        {
          apiKey: 'csk-made-up',
          account: {
            id: randomUUID(),
            name: 'Person',
            email: 'person@example.test',
            role: 'DEVELOPER',
          },
          createdAt: signedInAt,
          updatedAt: signedInAt,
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
      const telemetrySync = createDaemonTelemetrySyncModule({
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
        ...(createMaskingRunner ? { createMaskingRunner } : {}),
      });
      const graph = createRuntimeProfileGraph({
        profile: 'core',
        modules: [account.module, telemetrySync.module],
        identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
        phaseDeadlineMs: 5_000,
        shutdownTimeoutMs: 5_000,
      });
      await graph.start();
      closers.push(async () => {
        await graph.shutdown('test');
        await account.dispose();
      });
      return {
        service: telemetrySync.service,
        status: () =>
          graph.dispatcher.query(
            'core.config.telemetrySync.status.get',
            {},
            { caller: CALLER },
          ),
        share: () =>
          graph.dispatcher.instruction(
            'core.config.telemetrySync.session.ingestForShare',
            CHAT,
            { caller: CALLER },
          ),
      };
    }

    const startWithFaults = (): Promise<Daemon> =>
      startDaemon(
        () => new TranscriptMaskingRunner(join(folder, 'worker.cjs')),
      );

    beforeAll(() => {
      bundles = mkdtempSync(join(tmpdir(), 'share-masking-'));
      const source = join(__dirname, '../../../../../core-daemon/src');
      const entries: Record<string, Esbuild.BuildOptions> = {
        'shipped.cjs': {
          entryPoints: [join(source, 'transcript-masking-worker.ts')],
        },
        'faulty.cjs': {
          stdin: { contents: WORKER_WITH_FAULTS, resolveDir: source },
        },
      };
      for (const [name, entry] of Object.entries(entries))
        jest.requireActual<typeof Esbuild>('esbuild').buildSync({
          ...entry,
          outfile: join(bundles, name),
          bundle: true,
          platform: 'node',
          target: 'node24',
          format: 'cjs',
          logLevel: 'silent',
        });
      shipped = readFileSync(join(bundles, 'shipped.cjs'), 'utf8');
    });
    beforeEach(() => {
      folder = mkdtempSync(join(bundles, 'run-'));
      copyFileSync(join(bundles, 'faulty.cjs'), join(folder, 'worker.cjs'));
      dataRoot = join(folder, 'data');
      requests = [];
    });
    afterEach(async () => {
      jest.useRealTimers();
      release();
      Reflect.deleteProperty(globalThis, '__TRANSCRIPT_MASKING_WORKER__');
      for (const close of closers.splice(0)) await close();
    });
    afterAll(() => rmSync(bundles, { recursive: true, force: true }));

    const startAsBuilt = (): Promise<Daemon> => {
      Reflect.set(globalThis, '__TRANSCRIPT_MASKING_WORKER__', shipped);
      return startDaemon();
    };

    test('core-daemon answers a status request while a session is masked', async () => {
      saveSession([line('first'), line(`held password: ${SECRET}`)]);
      const daemon = await startWithFaults();
      const sharing = daemon.share();
      await until(isHeld);
      await expect(daemon.status()).resolves.toBeDefined();
      expect(requests).toEqual([]);
      release();
      await expect(answerOf(sharing)).resolves.toMatchObject({ status: 'ok' });
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toContain(SECRET);
    });

    test('a cancelled share ends while a turn is still being masked, and sends nothing', async () => {
      saveSession([line('first'), line('held')]);
      const daemon = await startWithFaults();
      const cancel = new AbortController();
      const sharing = daemon.service.ingestSessionForShare(CHAT, cancel.signal);
      await until(isHeld);
      cancel.abort();
      await expect(answerOf(sharing)).resolves.toEqual({
        status: 'incomplete',
        reason: 'Sharing was cancelled before anything was sent.',
      });
      release();
      expect(requests).toEqual([]);
    });

    test('uploads exactly what masking each turn and plan directly gives', async () => {
      saveSession(
        [
          line(`password: ${SECRET}`),
          line(privateKey(MAX_TELEMETRY_SHARE_BODY_BYTES)),
          `${line('kept')}\n${line(`token=${SECRET}`)}\n${line('kept')}`,
        ],
        [
          {
            id: 'plan',
            title: `password: ${SECRET}`,
            reviewStatus: 'approved',
            currentRevision: 2,
            summary: `token=${SECRET}`,
            content: `# Plan\npassword:\n${SECRET}\n${privateKey(1_000)}\nkept`,
            chatId: CHAT.chatId,
            createdAt: '2026-12-29T00:00:00.000Z',
            implementationStartedAt: '2026-12-29T00:00:00.000Z',
          },
        ],
      );
      const daemon = await startAsBuilt();
      await expect(answerOf(daemon.share())).resolves.toMatchObject({
        status: 'ok',
      });

      const { projectId, worktreeId, chatId } = CHAT;
      const { entries } = await loadFinishedChatEntriesFromDataRoot(
        dataRoot,
        projectId,
        worktreeId,
        chatId,
      );
      const turns = await Promise.all(
        entries.map(async (entry) =>
          mapAuditEntryToTurnPayload(entry, {
            transcriptBody: await loadTranscriptBodyFromDataRoot(
              dataRoot,
              entry,
            ),
            maxBodyBytes: MAX_TELEMETRY_SHARE_BODY_BYTES,
          }),
        ),
      );
      const saved = await listTrackedPlansDetailedFromDataRoot(
        dataRoot,
        projectId,
        worktreeId,
      );
      const plans = saved.plans.map((plan) =>
        mapTrackedPlanToPlanPayload(plan, {
          clientChatId: chatId,
          maxBodyBytes: MAX_TELEMETRY_SHARE_BODY_BYTES,
        }),
      );
      expect([turns.length, plans.length, requests.length]).toEqual([3, 1, 1]);
      const [sent = ''] = requests;
      const expected = JSON.stringify({
        workspace: {
          clientLocalId: `${projectId}-${RUN_SHARE_ID_SUFFIX}`,
          name: PROJECT_NAME,
          workspaceType: 'single-repo',
          worktrees: [
            {
              clientLocalId: `${worktreeId}-${RUN_SHARE_ID_SUFFIX}`,
              branchName: 'main',
              turns,
              plans,
            },
          ],
        },
        shareScope: 'private',
        fullSession: true,
      });
      expect(sent).toBe(expected);
      for (const hidden of [SECRET, KEY_LINE])
        expect(sent.includes(hidden)).toBe(false);
    });

    test.each([
      ['fails', 'fault:error'],
      ['crashes', 'fault:crash'],
      ['gives a wrong answer', 'fault:answer'],
      ['never ends', 'held'],
      ['has no worker in this build', 'no worker'],
    ])(
      'sends no part of a session when masking a turn %s',
      async (_name, fault) => {
        saveSession([
          line('first'),
          line(`${fault} password: ${SECRET}`),
          line('last'),
        ]);
        const daemon = await (fault === 'no worker'
          ? startDaemon()
          : startWithFaults());
        if (fault === 'held')
          jest.useFakeTimers({
            doNotFake: [
              'Date',
              'hrtime',
              'nextTick',
              'performance',
              'queueMicrotask',
              'setImmediate',
              'setInterval',
            ],
          });
        const sharing = daemon.share();
        if (fault === 'held') {
          await until(isHeld);
          await jest.advanceTimersByTimeAsync(60_000);
        }
        await expect(answerOf(sharing)).resolves.toEqual({
          status: 'incomplete',
          reason:
            fault === 'held'
              ? 'Hiding the secrets in this session took too long.'
              : 'The secrets in this session could not be hidden.',
        });
        expect(requests).toEqual([]);
      },
    );

    test.each([
      ['turn', 'A turn transcript in this session exceeds'],
      ['plan', 'A plan in this session exceeds'],
    ])(
      'sends no part of a session whose masked %s is too large',
      async (item, reason) => {
        const tooLarge = ordinary(MAX_TELEMETRY_SHARE_BODY_BYTES * 1.1);
        saveSession(
          [line('first'), item === 'turn' ? tooLarge : line('second')],
          item === 'plan'
            ? [
                {
                  id: 'plan',
                  title: 'Plan',
                  reviewStatus: 'approved',
                  content: tooLarge,
                },
              ]
            : [],
        );
        const daemon = await startAsBuilt();
        await expect(answerOf(daemon.share())).resolves.toEqual({
          status: 'incomplete',
          reason: `${reason} the share size limit.`,
        });
        expect(requests).toEqual([]);
      },
    );
  });
}
