import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { buildSync } from 'esbuild';
import { TranscriptMaskingRunner } from '@canopy/core-runtime/node/transcript-masking/runner';
import type { CoreConfigTelemetrySyncIngestEventParams } from '@canopy/protocol/canopy-core';
import type {
  AgentAuditEntry,
  AgentAuditTranscriptRequest,
  AgentAuditTranscriptResponse,
  AgentObservabilityUpdateEvent,
} from '@canopy/execution-engine/types/observability';
import type * as MainLogging from '../../lib/main-process-logging';
import type { AppDiagnosticRecord } from '../../observability/service';
import { registerShareMaskingSuite } from './share-masking-daemon-suite';
import { TelemetrySyncService } from '../telemetry-sync-service';

const PROJECT = 'made-up-project';
const WORKTREE = 'made-up-worktree';
const mockUnmaskable = 'made-up transcript text that cannot be masked';

let mockMaskingError = new Error('not set');
let mockDiagnosticsStoreFails = false;
let mockListener: ((event: AgentObservabilityUpdateEvent) => void) | undefined;
const mockDiagnostics: AppDiagnosticRecord[] = [];
const mockWarnings: unknown[][] = [];
const mockSent: CoreConfigTelemetrySyncIngestEventParams[] = [];

jest.mock('../../lib/main-process-logging', () => ({
  ...jest.requireActual<typeof MainLogging>('../../lib/main-process-logging'),
  logMainProcessWarn: (...line: unknown[]): void => {
    mockWarnings.push(line);
  },
}));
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
    }: AgentAuditTranscriptRequest): Promise<AgentAuditTranscriptResponse> =>
      Promise.resolve({
        type: 'success',
        lines: [id.includes('unmaskable') ? mockUnmaskable : 'made-up text'],
        truncation: { truncated: false, maxBytes: 1_000, storedBytes: 100 },
        injectedPrompts: [],
      }),
    recordAppDiagnostic: (record: AppDiagnosticRecord): void => {
      if (mockDiagnosticsStoreFails) throw new Error('The store is closed.');
      mockDiagnostics.push(record);
    },
  }),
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

const WORKER = `
import { readFileSync } from 'node:fs';
import { runTranscriptMaskingWorkerThread } from '@canopy/core-runtime/node/transcript-masking/worker';
import { prepareTelemetryBody } from '@canopy/desktop-shared/lib/telemetry-mapping';
runTranscriptMaskingWorkerThread(({ transcript }) => {
  if (transcript.includes(${JSON.stringify(mockUnmaskable)})) {
    const { type, message, name } = JSON.parse(readFileSync(__dirname + '/error.json', 'utf8'));
    throw Object.assign(new globalThis[type](message), { name });
  }
  return { body: prepareTelemetryBody(transcript) };
});
`;

let folder: string;

function maskingInWorker(): TranscriptMaskingRunner {
  writeFileSync(
    join(folder, 'error.json'),
    JSON.stringify({
      type: mockMaskingError instanceof RangeError ? 'RangeError' : 'Error',
      message: mockMaskingError.message,
      name: mockMaskingError.name,
    }),
  );
  return new TranscriptMaskingRunner(join(folder, 'worker.cjs'));
}

function maskingThatRejects(): TranscriptMaskingRunner {
  const masking = new TranscriptMaskingRunner(join(folder, 'worker.cjs'));
  jest.spyOn(masking, 'run').mockRejectedValue(mockMaskingError);
  return masking;
}

function finishedTurn(name: string): AgentAuditEntry {
  return {
    id: `chat:${PROJECT}/${WORKTREE}/${name}`,
    eventType: 'worktree_chat',
    status: 'success',
    provider: 'claude',
    label: 'Finished turn',
    startedAt: '2026-12-29T00:00:00.000Z',
    projectId: PROJECT,
    worktreeId: WORKTREE,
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
    toolCounts: {
      thinking: 0,
      bash: 0,
      read: 0,
      readLines: 0,
      writeEdit: 0,
      plan: 0,
      fileEdit: 0,
      fileAdd: 0,
      fileDelete: 0,
      search: 0,
      grep: 0,
      web: 0,
      agent: 0,
      workflow: 0,
      tasks: 0,
      taskStop: 0,
      skills: 0,
      monitor: 0,
      claude: 0,
      scheduleWakeup: 0,
      askUser: 0,
      scriptOutput: 0,
      watcher: 0,
      canopy: 0,
      graph: 0,
      appAdvisor: 0,
      pipelineEditor: 0,
      mcp: 0,
      other: 0,
    },
    hasTranscript: true,
  };
}

async function finishTurns(
  names: string[],
  masking = maskingInWorker(),
): Promise<void> {
  const service = new TelemetrySyncService({ masking });
  await service.start();
  mockListener?.({ type: 'entries', entries: names.map(finishedTurn) });
  const lastTurnEnded = (): boolean =>
    names.at(-1) === 'next' ? mockSent.length > 0 : mockWarnings.length > 0;
  const giveUpAt = Date.now() + 20_000;
  while (!lastTurnEnded() && Date.now() < giveUpAt)
    await new Promise((resolve) => setTimeout(resolve, 5));
  for (let round = 0; round < 100; round += 1)
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  await service.dispose();
}

const sentTurns = (): string[] =>
  mockSent.map((event) =>
    event.kind === 'turn' ? event.turn.clientTurnId : event.kind,
  );

describe('a finished turn whose transcript cannot be masked', () => {
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'telemetry-skipped-turn-'));
    buildSync({
      stdin: { contents: WORKER, resolveDir: __dirname },
      outfile: join(folder, 'worker.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
    });
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  beforeEach(() => {
    mockMaskingError = new RangeError('Maximum call stack size exceeded');
    mockDiagnosticsStoreFails = false;
    mockDiagnostics.length = 0;
    mockWarnings.length = 0;
    mockSent.length = 0;
  });

  it('is not sent, is recorded once, and lets the next turn through', async () => {
    await finishTurns(['unmaskable', 'next']);
    expect(sentTurns()).toEqual([finishedTurn('next').id]);
    expect(mockDiagnostics).toMatchObject([
      {
        kind: 'telemetry_upload_failed',
        reason: 'telemetry item skipped before upload (item=turn)',
        errorName: 'RangeError',
      },
    ]);
  });

  const secretMessage = {
    message: `${mockUnmaskable} in ${PROJECT}/${WORKTREE}`,
  };
  const secretName = { name: `${mockUnmaskable} in ${PROJECT}/${WORKTREE}` };

  it.each([
    ['message', 'the worker', secretMessage, maskingInWorker],
    ['name', 'the worker', secretName, maskingInWorker],
    ['message', 'the queue', secretMessage, maskingThatRejects],
    ['name', 'the queue', secretName, maskingThatRejects],
  ])(
    'is recorded and logged without its text or IDs when the error %s in %s holds them',
    async (_part, _place, details, masking) => {
      mockMaskingError = Object.assign(new Error('Masking failed'), details);
      await finishTurns(['unmaskable'], masking());
      expect(mockDiagnostics).toHaveLength(1);
      expect(mockWarnings).toHaveLength(1);
      const written = inspect([mockDiagnostics, mockWarnings], { depth: null });
      for (const secret of [
        mockUnmaskable,
        PROJECT,
        WORKTREE,
        mockMaskingError.message,
        'Transcript masking',
      ])
        expect(written).not.toContain(secret);
    },
  );

  it('lets later turns through when it cannot be recorded', async () => {
    mockDiagnosticsStoreFails = true;
    await finishTurns([
      ...[1, 2, 3, 4, 5].map((turn) => `unmaskable-${turn}`),
      'next',
    ]);
    expect(sentTurns()).toEqual([finishedTurn('next').id]);
  });
});

registerShareMaskingSuite();
