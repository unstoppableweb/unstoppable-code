import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type * as WorkerThreads from 'node:worker_threads';
import { buildSync, type BuildOptions } from 'esbuild';
import { TranscriptMaskingRunner } from '@canopy/core-runtime/node/transcript-masking/runner';
import { defaultToolCounts } from '@canopy/core-runtime/observability';
import { prepareTelemetryBody } from '@canopy/desktop-shared/lib/telemetry-mapping';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import type {
  AgentAuditEntry,
  AgentAuditTranscriptRequest,
  AgentAuditTranscriptResponse,
  AgentObservabilityUpdateEvent,
} from '@canopy/execution-engine/types/observability';
import {
  MAX_TELEMETRY_BODY_BYTES,
  MAX_TELEMETRY_SHARE_BODY_BYTES,
} from '@canopy/protocol';
import type { CoreConfigTelemetrySyncIngestEventParams } from '@canopy/protocol/canopy-core';
import { mapAuditEntryToTurnPayload } from '../../../../../core-daemon/src/telemetry-sync/helpers';
import type * as PlanPersistence from '../../lib/plan-persistence';
import type * as SummaryPersistence from '../../lib/worktree-summary-persistence';
import type { AppDiagnosticRecord } from '../../observability/service';
import { TelemetrySyncService } from '../telemetry-sync-service';

let mockListener: ((event: AgentObservabilityUpdateEvent) => void) | undefined;
let mockPlanListener: ((plan: TrackedPlanData) => void) | undefined;
let mockSummaryListener:
  | SummaryPersistence.WorktreeSummaryChangeListener
  | undefined;
const mockTranscripts = new Map<string, string>();
const mockRead: string[] = [];
const mockSent: CoreConfigTelemetrySyncIngestEventParams[] = [];
const mockDiagnostics: AppDiagnosticRecord[] = [];

jest.mock('../../memory/local/policy', () => ({
  resolveLocalMemoryPolicy: (): Promise<object> =>
    Promise.resolve({ kind: 'unscoped' }),
}));
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    subscribe: (
      listener: (event: AgentObservabilityUpdateEvent) => void,
    ): (() => void) => {
      mockListener = listener;
      return () => {
        mockListener = undefined;
      };
    },
    loadTranscript: ({
      id,
    }: AgentAuditTranscriptRequest): Promise<AgentAuditTranscriptResponse> => {
      mockRead.push(id);
      return Promise.resolve({
        type: 'success',
        lines: (mockTranscripts.get(id) ?? '').split('\n'),
        truncation: { truncated: false, maxBytes: 1_000, storedBytes: 100 },
        injectedPrompts: [],
      });
    },
    recordAppDiagnostic: (record: AppDiagnosticRecord): void => {
      mockDiagnostics.push(record);
    },
  }),
}));
jest.mock('../../lib/plan-persistence', () => ({
  ...jest.requireActual<typeof PlanPersistence>('../../lib/plan-persistence'),
  addPlanContentChangeListener: (
    listener: (plan: TrackedPlanData) => void,
  ): void => {
    mockPlanListener = listener;
  },
}));
jest.mock('../../lib/worktree-summary-persistence', () => ({
  ...jest.requireActual<typeof SummaryPersistence>(
    '../../lib/worktree-summary-persistence',
  ),
  addWorktreeSummaryChangeListener: (
    listener: SummaryPersistence.WorktreeSummaryChangeListener,
  ): void => {
    mockSummaryListener = listener;
  },
}));
jest.mock('../../lib/daemon-telemetry-sync-route', () => ({
  setTelemetryHostContextProvider: (): void => undefined,
  clearTelemetryHostContextProvider: (): void => undefined,
  ensureTelemetryHostContextInDaemon: (): Promise<void> => Promise.resolve(),
  subscribeTelemetrySyncSnapshotsInDaemon: () => (): void => undefined,
  subscribeDaemonTelemetrySyncReconnected: () => (): void => undefined,
  registerTelemetrySyncBeforeTeardownFlush: () => (): void => undefined,
  ingestTelemetryEventInDaemon: (
    params: CoreConfigTelemetrySyncIngestEventParams,
  ): Promise<void> => {
    mockSent.push(params);
    return Promise.resolve();
  },
}));

jest.setTimeout(60_000);

const REPO = resolve(__dirname, '../../../../../..');
const SERVICES = join(REPO, 'apps/desktop-app/src/main/services');
const SECRET = 'made-up-secret-value';
const KEY_LINE = 'MADEUPKEYLINE'.repeat(5);
const privateKey = (lines: number): string =>
  [
    ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
    ...Array.from({ length: lines }, () => KEY_LINE),
    ['-----END', 'PRIVATE KEY-----'].join(' '),
  ].join('\n');
const LETTERS = 'a'.repeat(8 * 1024 * 1024);
const ordinary = (bytes: number): string => {
  const line = `${JSON.stringify({ type: 'text', text: 'made-up words '.repeat(20) })}\n`;
  return line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
};

const WORKER_WITH_FAULTS = `
import { existsSync, writeFileSync } from 'node:fs';
import { runTranscriptMaskingWorkerThread } from '@canopy/core-runtime/node/transcript-masking/worker';
import { prepareTelemetryBody } from '@canopy/desktop-shared/lib/telemetry-mapping';
const pause = new Int32Array(new SharedArrayBuffer(4));
const wait = (done) => { while (!done()) Atomics.wait(pause, 0, 0, 5); };
runTranscriptMaskingWorkerThread((request) => {
  const text = request.transcript;
  if (text.includes('fault:error')) throw new RangeError(text);
  if (text.includes('fault:crash')) process.exit(1);
  if (text.includes('fault:answer')) return { unmasked: text };
  if (text.includes('fault:endless')) wait(() => false);
  if (text.includes('held')) {
    writeFileSync(__dirname + '/held', '');
    wait(() => existsSync(__dirname + '/released'));
  }
  return { body: prepareTelemetryBody(text) };
});
`;

let bundles: string;
let folder: string;
let service: TelemetrySyncService;

function finishedTurn(name: string): AgentAuditEntry {
  return {
    id: name,
    eventType: 'worktree_chat',
    status: 'success',
    provider: 'claude',
    label: 'Finished turn',
    startedAt: '2026-12-29T00:00:00.000Z',
    projectId: 'made-up-project',
    worktreeId: 'made-up-worktree',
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
}

function finishTurn(name: string, transcript: string): void {
  mockTranscripts.set(name, transcript);
  mockListener?.({ type: 'entries', entries: [finishedTurn(name)] });
}

async function start(
  worker?: 'shipped' | 'faulty',
  deadlineMs?: number,
): Promise<void> {
  const masking = worker && {
    masking: new TranscriptMaskingRunner(
      worker === 'shipped'
        ? join(bundles, 'shipped.cjs')
        : join(folder, 'worker.cjs'),
      deadlineMs,
    ),
  };
  service = new TelemetrySyncService({ ...masking });
  await service.start();
}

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

const isHeld = (): boolean => existsSync(join(folder, 'held'));
const release = (): void => writeFileSync(join(folder, 'released'), '');
const sentTurns = (): string[] =>
  mockSent.map((event) =>
    event.kind === 'turn' ? event.turn.clientTurnId : event.kind,
  );

const oneSkippedTurn = (errorName: string): object[] => [
  {
    kind: 'telemetry_upload_failed',
    reason: 'telemetry item skipped before upload (item=turn)',
    errorName,
  },
];

function build(entry: BuildOptions, outfile: string): void {
  buildSync({
    ...entry,
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
}

describe('transcripts are masked off the main thread', () => {
  beforeAll(() => {
    bundles = mkdtempSync(join(tmpdir(), 'telemetry-masking-'));
    build(
      { entryPoints: [join(SERVICES, 'telemetry-masking-worker.ts')] },
      join(bundles, 'shipped.cjs'),
    );
    build(
      { stdin: { contents: WORKER_WITH_FAULTS, resolveDir: SERVICES } },
      join(bundles, 'faulty.cjs'),
    );
  });
  beforeEach(() => {
    folder = mkdtempSync(join(bundles, 'run-'));
    writeFileSync(
      join(folder, 'worker.cjs'),
      readFileSync(join(bundles, 'faulty.cjs')),
    );
    mockTranscripts.clear();
    mockRead.length = 0;
    mockSent.length = 0;
    mockDiagnostics.length = 0;
  });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    release();
    await service.dispose();
  });
  afterAll(() => rmSync(bundles, { recursive: true, force: true }));

  test('the app keeps working while a transcript is masked', async () => {
    await start('faulty');
    finishTurn('large', `held\npassword: ${SECRET}`);
    await until(isHeld);
    await new Promise((done) => setTimeout(done, 1));
    expect(mockSent).toEqual([]);
    release();
    await until(() => mockSent.length > 0);
    expect(mockSent).toMatchObject([
      { turn: { clientTurnId: 'large', body: 'held\npassword: <redacted>' } },
    ]);
  });

  test.each([
    ['a secret after a line break', `first\npassword:\n${SECRET}\nlast`],
    ['a private key over many lines', `first\n${privateKey(30)}\nlast`],
    [
      'a private key where the text is cut',
      `${ordinary(MAX_TELEMETRY_BODY_BYTES - 1_000)}\n${privateKey(60)}\nlast`,
    ],
    [
      'more text than is uploaded',
      `password: ${SECRET}\n${ordinary(MAX_TELEMETRY_BODY_BYTES * 2)}`,
    ],
    [
      'an emoji where the text is cut',
      `password: ${SECRET} ${'😀'.repeat(MAX_TELEMETRY_BODY_BYTES / 4)}`,
    ],
  ])('uploads what masking it directly gives: %s', async (_name, text) => {
    await start('shipped');
    finishTurn('turn', text);
    mockPlanListener?.({
      id: 'plan',
      projectId: 'made-up-project',
      worktreeId: 'made-up-worktree',
      source: 'claude',
      title: `password: ${SECRET}`,
      content: text,
      reviewStatus: 'approved',
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
      latestRevisionNumber: 1,
      revisions: [],
      linkedExecutionIds: ['execution'],
    });
    await until(() => mockSent.length === 2);
    const body = prepareTelemetryBody(text);
    const contentHash = createHash('sha256').update(body, 'utf8').digest('hex');
    for (const event of mockSent) {
      if (event.kind !== 'turn' && event.kind !== 'plan')
        throw new Error(`Unexpected ${event.kind}`);
      const sent = event.kind === 'turn' ? event.turn : event.plan;
      expect(sent.body === body).toBe(true);
      expect(sent.contentHash).toBe(contentHash);
      for (const secret of [SECRET, KEY_LINE])
        expect(JSON.stringify(event).includes(secret)).toBe(false);
    }
    expect(mockSent.find((event) => event.kind === 'plan')).toMatchObject({
      plan: {
        title: 'password: <redacted>',
        planTextBytes: Buffer.byteLength(body),
        planLineCount: body.split('\n').length,
      },
    });
  });

  test.each([
    ['alone', '', '', LETTERS.slice(0, MAX_TELEMETRY_BODY_BYTES)],
    ['after csk_', 'csk_A', '', '<redacted-token>'],
    ['after github_pat_', 'github_pat_', '', '<redacted-token>'],
    ['after ghp_', 'ghp_', '', '<redacted-token>'],
    ['after xoxb-', 'xoxb-', '', '<redacted-token>'],
    ['after sk-', 'sk-', '', '<redacted-token>'],
    ['after sk_live_', 'sk_live_', '', '<redacted-token>'],
    ['before a Windows home folder', '', ':\\Users\\bob', '<user-home>'],
    ['before the end of an email address', '', '@b.co', '<redacted-email>'],
  ])(
    'masks and uploads 8 MB of letters %s',
    async (_name, before, after, masked) => {
      await start('shipped');
      finishTurn('turn', `${before}${LETTERS}${after}`);
      await until(() => mockSent.length + mockDiagnostics.length > 0);
      expect(mockDiagnostics).toEqual([]);
      expect(mockSent).toHaveLength(1);
      const [event] = mockSent;
      const body = event?.kind === 'turn' ? event.turn.body : undefined;
      expect(body === masked).toBe(true);
    },
  );

  test.each([
    ['a Bot', `bot--${'0'.repeat(26)}`, false],
    ['a chat outside a project', 'standalone-chat', false],
    ['a plan chat', 'plan-explore-chat', false],
    ['a code review chat', 'code-review-chat', false],
    ['an ordinary project', 'made-up-project', true],
  ])(
    'removes Bot memory before a secret next to it hides its tag: %s',
    async (_name, projectId, keepsText) => {
      const memory = 'made-up memory';
      const text = [
        'first',
        'password:',
        `<local_memory>\nsome notes, ${memory}\n</local_memory>`,
        `token=ab<local_memory>some notes, ${memory}</local_memory>`,
        `password: ${SECRET}`,
        'and last',
      ].join('\n');
      const at = '2026-12-29T00:00:00.000Z';
      const worktreeId = 'made-up-worktree';
      await start('shipped');
      mockTranscripts.set(
        'turn',
        JSON.stringify({ type: 'user', message: { content: text } }),
      );
      mockListener?.({
        type: 'entries',
        entries: [{ ...finishedTurn('turn'), projectId }],
      });
      mockPlanListener?.({
        id: 'plan',
        projectId,
        worktreeId,
        source: 'claude',
        title: text,
        content: text,
        reviewStatus: 'approved',
        createdAt: at,
        updatedAt: at,
        latestRevisionNumber: 1,
        revisions: [],
        linkedExecutionIds: [],
      });
      mockSummaryListener?.({
        projectId,
        worktreeId,
        summary: {
          title: 'first password:',
          description: `<local_memory>\nsome notes, ${memory}`,
          highlights: [
            `${memory}</local_memory>`,
            `password: ${SECRET}`,
            'last',
          ],
          generatedAt: at,
          turnCountAtGeneration: 1,
          lastFullRefreshAt: at,
          lastFullRefreshTurnCount: 1,
        },
        snapshotId: 'snapshot',
        isNewSnapshot: false,
      });
      await until(() => mockSent.length === 3);
      const sent: Record<string, string | undefined> = {};
      for (const event of mockSent) {
        if (event.kind === 'turn') sent.turn = event.turn.body;
        if (event.kind === 'summary') sent.summary = event.summary;
        if (event.kind === 'plan') {
          sent.planTitle = event.plan.title;
          sent.plan = event.plan.body;
        }
      }
      const holding = (words: string): string[] =>
        Object.keys(sent)
          .filter((name) => sent[name]?.includes(words))
          .sort();
      const all = ['plan', 'planTitle', 'summary', 'turn'];
      expect(holding(memory)).toEqual(keepsText ? all : []);
      expect(holding(SECRET)).toEqual([]);
      expect(holding('first')).toEqual(all);
      expect(holding('last')).toEqual(all);
    },
  );

  test('core-daemon masks 8 MB of letters in a shared turn, and still finds it too large without a secret to mask', () => {
    const tooLarge = jest.fn();
    const share = (transcriptBody: string): string | undefined =>
      mapAuditEntryToTurnPayload(finishedTurn('turn'), {
        transcriptBody,
        maxBodyBytes: MAX_TELEMETRY_SHARE_BODY_BYTES,
        onBodyClipped: tooLarge,
      })?.body;
    expect(share(`ghp_${LETTERS}`) === '<redacted-token>').toBe(true);
    expect(tooLarge).not.toHaveBeenCalled();
    share(LETTERS);
    expect(tooLarge).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['fails', 'error', 'RangeError', undefined],
    ['crashes', 'crash', 'Error', undefined],
    ['gives a wrong answer', 'answer', 'Error', undefined],
    ['never ends', 'endless', 'TimeoutError', 5_000],
  ])(
    'sends nothing of a turn whose masking %s, reports it once and masks the next one',
    async (_name, fault, errorName, deadlineMs) => {
      await start('faulty', deadlineMs);
      finishTurn('failing', `fault:${fault}\npassword: ${SECRET}`);
      finishTurn('next', `password: ${SECRET}`);
      await until(() => mockSent.length > 0);
      expect(sentTurns()).toEqual(['next']);
      expect(mockSent).toMatchObject([
        { turn: { body: 'password: <redacted>' } },
      ]);
      expect(mockDiagnostics).toMatchObject(oneSkippedTurn(errorName));
    },
  );

  test('sends nothing when the worker file is missing, and the build makes the file the app starts', async () => {
    const workerThreads = jest.requireActual<typeof WorkerThreads>(
      'node:worker_threads',
    );
    const { Worker } = workerThreads;
    const files: string[] = [];
    jest.spyOn(workerThreads, 'Worker').mockImplementation((file, options) => {
      files.push(String(file));
      return new Worker(file, options);
    });
    await start();
    finishTurn('turn', `password: ${SECRET}`);
    await until(() => mockDiagnostics.length > 0);
    await service.dispose();
    expect(mockSent).toEqual([]);
    expect(mockDiagnostics).toMatchObject(oneSkippedTurn('Error'));

    const [file = 'no worker'] = files;
    expect(
      readFileSync(
        join(REPO, 'apps/desktop-app/electron.vite.config.ts'),
        'utf8',
      ),
    ).toContain(`outfile: '${basename(file)}'`);
  });

  test('a newer version of a turn is the last one sent', async () => {
    await start('faulty');
    finishTurn('turn', 'held\nolder');
    await until(isHeld);
    finishTurn('turn', 'newer');
    await new Promise((done) => setTimeout(done, 200));
    expect(mockSent).toEqual([]);
    release();
    await until(() => mockSent.length === 2);
    expect(mockSent).toMatchObject([
      { turn: { body: 'held\nolder' } },
      { turn: { body: 'newer' } },
    ]);
  });

  test('a waiting turn is read only when the worker is free', async () => {
    await start('faulty');
    finishTurn('first', 'held');
    await until(isHeld);
    const waiting = Array.from({ length: 8 }, (_, turn) => `waiting-${turn}`);
    for (const name of waiting) finishTurn(name, name);
    await new Promise((done) => setTimeout(done, 200));
    expect(mockRead).toEqual(['first']);
    release();
    await until(() => mockSent.length === 9);
    expect(sentTurns()).toEqual(['first', ...waiting]);
  });

  test.each([
    ['sends a turn that is masked in time', true, ['turn'], []],
    ['gives up on a turn that is not', false, [], oneSkippedTurn('AbortError')],
  ])('quitting %s', async (_name, inTime, sent, skipped) => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'hrtime', 'queueMicrotask'],
    });
    await start('faulty');
    finishTurn('turn', 'held');
    await until(isHeld);
    let quit = false;
    const quitting = service.dispose().then(() => {
      quit = true;
    });
    if (inTime) release();
    else await jest.advanceTimersByTimeAsync(5_000);
    await until(() => quit);
    await quitting;
    expect(sentTurns()).toEqual(sent);
    expect(mockDiagnostics).toHaveLength(skipped.length);
    expect(mockDiagnostics).toMatchObject(skipped);
  });
});
