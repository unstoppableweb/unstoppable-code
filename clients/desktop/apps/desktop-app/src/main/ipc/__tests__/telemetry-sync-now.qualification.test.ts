/**
 * `telemetry-sync:sync-now` (CAN-7927): the "Try again" behind Settings ›
 * Privacy's Share activity row after a failed sync. The handler drains the
 * telemetry sync service's waiting uploads now, and answers with the status
 * as it stands once that attempt has finished, so a failed upload comes back
 * as `lastError` on the status and never as a rejection.
 *
 * The real handlers run over the real sync service and pause monitor. Only
 * the cloud ingest request is a stand-in, and the test decides when and how
 * each one answers: the reply has to stay open for as long as the upload does.
 * An accepted request is answered as the ingest route answers it, with a ref
 * for each worktree and turn it carried, so an upload without the queued turn
 * records nothing for it.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultToolCounts } from '@canopy/core-runtime/observability';
import {
  IPC_CHANNELS,
  type AgentAuditEntry,
} from '@canopy/desktop-shared/types';
import type * as TelemetrySyncModule from '../../services/telemetry-sync-service';
import type { TelemetrySyncPauseMonitor } from '../../services/telemetry-sync-pause';

const PROJECT_ID = 'project-sync-now-1';
const WORKTREE_ID = 'worktree-sync-now-1';
const TURN_ID = 'turn-sync-now-1';

class MockCloudError extends Error {
  readonly serverCode: string | undefined = undefined;
  constructor(
    message: string,
    readonly status: number | undefined,
  ) {
    super(message);
  }
}

/** One ingest request the cloud has received and not answered yet. */
interface MockHeldUpload {
  succeed(): void;
  fail(status: number): void;
}

const mockHandlers = new Map<
  string,
  (event: unknown, ...args: unknown[]) => Promise<unknown>
>();
const mockObservabilityListeners = new Set<(event: unknown) => void>();
/** Held uploads no press has picked up yet, oldest first. */
const mockHeldUploads: MockHeldUpload[] = [];
/** Every held upload that has no answer yet, picked up or not. */
const mockOpenUploads = new Set<MockHeldUpload>();
/** The body of every ingest request sent, oldest first. */
const mockUploadBodies: string[] = [];
let mockUploadRequests = 0;
/** False once the test is over: the closing drain is answered at once. */
let mockHoldUploads = true;
let mockDataDir = '';

jest.mock('../register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, ...args: unknown[]) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
  // The presence heartbeat's one-way listener; nothing here sends one.
  onIpcMessage: (): (() => void) => () => undefined,
}));
jest.mock('../../lib/window-send', () => ({ sendToWindow: jest.fn() }));
jest.mock('../../canopy-cloud/client', () => ({
  CanopyCloudClientError: MockCloudError,
  requestCanopyCloudJson: (_path: string, init: unknown): Promise<unknown> => {
    mockUploadRequests += 1;
    const body = mockRequestBody(init);
    mockUploadBodies.push(body);
    if (!mockHoldUploads) return Promise.resolve(mockIngestAccepted(body));
    return new Promise((resolve, reject) => {
      const upload: MockHeldUpload = {
        succeed: (): void => {
          mockOpenUploads.delete(upload);
          resolve(mockIngestAccepted(body));
        },
        fail: (status: number): void => {
          mockOpenUploads.delete(upload);
          reject(new MockCloudError('refused', status));
        },
      };
      mockHeldUploads.push(upload);
      mockOpenUploads.add(upload);
    });
  },
}));
jest.mock('../../canopy-cloud/oauth-login', () => ({
  getDesktopOAuthClientDeviceId: (): Promise<string> =>
    Promise.reject(new Error('no OAuth device id in this test')),
}));
jest.mock('../../lib/canopy-cloud-account-store', () => ({
  getCanopyCloudCredentials: (): Promise<unknown> =>
    Promise.resolve({ organizations: [], teams: [] }),
}));
jest.mock('../../lib/org-billing-state', () => ({
  loadStoredOrgBillingStates: (): Promise<Record<string, never>> =>
    Promise.resolve({}),
}));
jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<object>('../../lib/paths'),
  getTelemetrySyncMapFilePath: (): string =>
    join(mockDataDir, 'telemetry-sync-map.json'),
  getTelemetrySyncQueueFilePath: (): string =>
    join(mockDataDir, 'telemetry-sync-queue.jsonl'),
}));
jest.mock('../../lib/preferences-store', () => ({
  peekPreferencesLoadError: (): null => null,
  readPreferencesFile: (): Promise<unknown> =>
    Promise.resolve({
      telemetrySharing: {
        metadata: 'private',
        transcripts: 'off',
        plans: 'off',
        summaries: 'off',
      },
      dataSharingOptInHistory: [],
    }),
}));
jest.mock('../../lib/telemetry-enforcement-state', () => ({
  emptyTelemetryEnforcementByOrganization: (): Map<string, never> =>
    new Map<string, never>(),
  loadStoredTelemetryEnforcementByOrganization: (): Promise<
    Map<string, never>
  > => Promise.resolve(new Map<string, never>()),
  recordTelemetryEnforcementReadFailure: (): void => undefined,
}));
jest.mock('../../lib/work-owner', () => ({
  resolveWorkOwnerOrganization: (): Promise<{ kind: 'none' }> =>
    Promise.resolve({ kind: 'none' }),
  workOwnerContextForSelection: (): object => ({}),
}));
jest.mock('../../lib/sidebar-items', () => ({
  readWorkspaceIndexEntry: (): Promise<unknown> =>
    Promise.resolve({ name: 'Sync now project', type: 'single-repo' }),
}));
jest.mock('../../lib/workspace-persistence', () => ({
  readWorkspaceConfigDetailed: (): Promise<unknown> =>
    Promise.resolve({ config: {}, authority: 'ok', ownerMalformed: false }),
  readWorkspaceWorktrees: (): Promise<unknown[]> =>
    Promise.resolve([{ id: WORKTREE_ID, branchName: 'feature/sync-now' }]),
}));
jest.mock('../../lib/space-notification-scope', () => ({
  resolveSpaceNotificationScope: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../../memory/local/policy', () => ({
  resolveLocalMemoryPolicy: (): Promise<{ kind: 'unscoped' }> =>
    Promise.resolve({ kind: 'unscoped' }),
}));
jest.mock('../../local-only/policy', () => ({
  allowsAutomaticCall: (): boolean => true,
}));
jest.mock('../../lib/e2e-gate', () => ({ isE2eBuild: (): boolean => false }));
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    subscribe: (listener: (event: unknown) => void): (() => void) => {
      mockObservabilityListeners.add(listener);
      return () => mockObservabilityListeners.delete(listener);
    },
    recordAppDiagnostic: (): void => undefined,
    recordSessionDiagnostic: (): void => undefined,
  }),
}));
jest.mock('../../lib/plan-persistence', () => ({
  addPlanContentChangeListener: (): void => undefined,
  addPlanShareChangeListener: (): void => undefined,
  listTrackedPlans: (): Promise<unknown[]> => Promise.resolve([]),
  removePlanContentChangeListener: (): void => undefined,
  removePlanShareChangeListener: (): void => undefined,
}));
jest.mock('../../lib/worktree-summary-persistence', () => ({
  addWorktreeSummaryChangeListener: (): void => undefined,
  removeWorktreeSummaryChangeListener: (): void => undefined,
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: (): void => undefined,
}));

/** A finished chat turn: one queued activity item, counted as pending. */
function finishedTurn(): AgentAuditEntry {
  return {
    id: TURN_ID,
    eventType: 'worktree_chat',
    status: 'success',
    provider: 'claude',
    label: 'Turn',
    startedAt: '2026-11-28T10:00:00.000Z',
    tokens: {
      input: 1,
      output: 1,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    },
    messageCount: 2,
    assistantMessageCount: 1,
    toolUseCount: 0,
    subAgentCount: 0,
    toolCounts: defaultToolCounts(),
    projectId: PROJECT_ID,
    worktreeId: WORKTREE_ID,
    chatId: 'chat-sync-now-1',
    hasTranscript: false,
  };
}

/** Lets everything that can already run, run. An upload held open cannot. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 25; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function invoke(channel: string): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`${channel} is not registered`);
  return handler({});
}

function getStatus(): Promise<unknown> {
  return invoke(IPC_CHANNELS.telemetrySyncGetStatus);
}

function field(reply: unknown, name: string): unknown {
  return typeof reply === 'object' && reply !== null
    ? Reflect.get(reply, name)
    : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? Array.from<unknown>(value) : [];
}

function mockRequestBody(init: unknown): string {
  const body = field(init, 'body');
  if (typeof body !== 'string') throw new Error('Expected a JSON body');
  return body;
}

/** The worktrees one ingest request carried. */
function uploadedWorktrees(body: string): unknown[] {
  const request: unknown = JSON.parse(body);
  return list(field(field(request, 'workspace'), 'worktrees'));
}

/**
 * The ingest route's answer to an accepted request: a ref for the workspace,
 * and for each worktree and turn the request carried, under the ids it sent.
 */
function mockIngestAccepted(body: string): unknown {
  const request: unknown = JSON.parse(body);
  return {
    workspace: {
      clientLocalId: field(field(request, 'workspace'), 'clientLocalId'),
      externalId: 'server-workspace',
      worktrees: uploadedWorktrees(body).map((worktree) => ({
        clientLocalId: field(worktree, 'clientLocalId'),
        externalId: 'server-worktree',
        turns: list(field(worktree, 'turns')).map((turn) => ({
          clientTurnId: field(turn, 'clientTurnId'),
          externalId: `server-${String(field(turn, 'clientTurnId'))}`,
        })),
        plans: [],
        pullRequests: [],
        pipelineRuns: [],
        summaries: [],
      })),
    },
  };
}

/** The queued turn's ref in the sync map on disk, once an upload stored it. */
async function savedTurnRef(): Promise<unknown> {
  const syncMap: unknown = JSON.parse(
    await readFile(join(mockDataDir, 'telemetry-sync-map.json'), 'utf8'),
  );
  return [
    'workspaces',
    PROJECT_ID,
    'worktrees',
    WORKTREE_ID,
    'targets',
    'private',
    'turns',
    TURN_ID,
  ].reduce(field, syncMap);
}

/** A time the status must carry. */
function stamp(reply: unknown, name: string): string {
  const value = field(reply, name);
  if (typeof value !== 'string') throw new Error(`${name} is not set`);
  return value;
}

/**
 * How long a step may take to come about. The service reads and writes real
 * files on the way, so the wait is measured in time, not in event-loop turns:
 * a loaded machine gets through hundreds of turns before one write lands.
 */
const STEP_DEADLINE_MS = 20_000;

/** The first value `read` gives, asked again until the deadline. */
async function eventually<T>(
  what: string,
  read: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const deadline = Date.now() + STEP_DEADLINE_MS;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(what);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** The ingest request the service is waiting on, once it has been sent. */
function heldUpload(): Promise<MockHeldUpload> {
  return eventually('No upload was sent', () => mockHeldUploads.shift());
}

/**
 * Press "Try again". The upload it sends is held open, and the reply must
 * still be open with it: a reply sent early would carry the status from
 * before the attempt.
 */
async function pressTryAgain(): Promise<{
  reply: Promise<unknown>;
  upload: MockHeldUpload;
}> {
  const requestsBefore = mockUploadRequests;
  let replied = false;
  const reply = invoke(IPC_CHANNELS.telemetrySyncSyncNow);
  const markReplied = (): void => {
    replied = true;
  };
  void reply.then(markReplied, markReplied);
  const upload = await heldUpload();
  await settle();
  expect(replied).toBe(false);
  // One press is one attempt at what is waiting.
  expect(mockUploadRequests).toBe(requestsBefore + 1);
  // What it sends is the queued turn, in its worktree.
  const worktrees = uploadedWorktrees(mockUploadBodies[requestsBefore] ?? '{}');
  expect(
    worktrees.map((worktree) => field(worktree, 'sourceClientLocalId')),
  ).toEqual([WORKTREE_ID]);
  expect(
    list(field(worktrees[0], 'turns')).map((turn) =>
      field(turn, 'clientTurnId'),
    ),
  ).toEqual([TURN_ID]);
  return { reply, upload };
}

// Each case waits on real file writes; see `STEP_DEADLINE_MS`.
jest.setTimeout(60_000);

describe('telemetry-sync:sync-now', () => {
  let telemetry: typeof TelemetrySyncModule;
  let monitor: TelemetrySyncPauseMonitor;

  beforeEach(async () => {
    mockDataDir = await mkdtemp(join(tmpdir(), 'telemetry-sync-now-'));
    mockHandlers.clear();
    mockObservabilityListeners.clear();
    mockHeldUploads.length = 0;
    mockOpenUploads.clear();
    mockUploadBodies.length = 0;
    mockUploadRequests = 0;
    mockHoldUploads = true;
    jest.resetModules();
    telemetry = await import('../../services/telemetry-sync-service');
    await telemetry.getTelemetrySyncService().start();
    const pauseHost = await import('../../services/telemetry-sync-pause-host');
    monitor = pauseHost.getTelemetrySyncPauseMonitor();
    const ipc = await import('../telemetry-sync');
    ipc.registerTelemetrySyncHandlers(() => null);

    // A turn finishes and waits for its upload; nothing has been tried yet.
    for (const listener of Array.from(mockObservabilityListeners)) {
      listener({ type: 'entries', entries: [finishedTurn()] });
    }
    await eventually('The finished turn was not queued', async () =>
      field(await getStatus(), 'pendingCount') === 1 ? true : undefined,
    );
    await expect(getStatus()).resolves.toMatchObject({
      pendingCount: 1,
      lastSyncedAt: null,
      lastErrorAt: null,
      lastError: null,
    });
  });

  afterEach(async () => {
    // Whatever is still open or queued uploads on the way out, so the
    // closing drain ends even after a failed case left an upload held.
    mockHoldUploads = false;
    for (const upload of Array.from(mockOpenUploads)) upload.succeed();
    monitor.dispose();
    await telemetry.getTelemetrySyncService().dispose();
    await rm(mockDataDir, { recursive: true, force: true });
  });

  it('uploads what is waiting and answers with the status after it', async () => {
    // The sync fails first, which is what offers Try again.
    const failed = await pressTryAgain();
    failed.upload.fail(503);
    await expect(failed.reply).resolves.toMatchObject({
      pendingCount: 1,
      lastSyncedAt: null,
      lastError: 'upload-failed',
    });
    // Nothing is recorded for a turn the cloud refused.
    await expect(savedTurnRef()).resolves.toBeUndefined();

    const retried = await pressTryAgain();
    retried.upload.succeed();
    const recovered = await retried.reply;
    expect(recovered).toMatchObject({
      isSyncing: false,
      pendingCount: 0,
      lastErrorAt: null,
      lastError: null,
    });
    expect(Date.parse(stamp(recovered, 'lastSyncedAt'))).not.toBeNaN();
    // The retry delivered the turn: its ref is in the sync map on disk.
    await expect(savedTurnRef()).resolves.toEqual({
      externalId: `server-${TURN_ID}`,
    });
  });

  it('reports an upload that failed again on the status, not as a rejection', async () => {
    const first = await pressTryAgain();
    first.upload.fail(503);
    const failed = await first.reply;
    expect(failed).toMatchObject({
      isSyncing: false,
      pendingCount: 1,
      lastError: 'upload-failed',
    });
    const failedAt = stamp(failed, 'lastErrorAt');

    // The second failure happens later than the first, so its status is not
    // the one the press started from.
    const again = await pressTryAgain();
    while (new Date().toISOString() <= failedAt) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    again.upload.fail(503);
    const failedAgain = await again.reply;
    expect(failedAgain).toMatchObject({
      isSyncing: false,
      pendingCount: 1,
      lastError: 'upload-failed',
    });
    expect(Date.parse(stamp(failedAgain, 'lastErrorAt'))).toBeGreaterThan(
      Date.parse(failedAt),
    );
  });

  // A press must not move a failing upload closer to being dropped: only the
  // service's own spaced retries count toward giving up.
  it('keeps the upload queued however often a failing retry is pressed', async () => {
    const presses = telemetry.MAX_TELEMETRY_CONSECUTIVE_SERVER_REJECTIONS + 2;
    for (let press = 0; press < presses; press += 1) {
      const attempt = await pressTryAgain();
      attempt.upload.fail(503);
      await expect(attempt.reply).resolves.toMatchObject({
        pendingCount: 1,
        lastError: 'upload-failed',
      });
    }
  });
});
