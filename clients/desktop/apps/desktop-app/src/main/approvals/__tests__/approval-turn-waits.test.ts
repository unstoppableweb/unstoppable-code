import type * as InMemoryApprovalDaemonModule from '../../__tests__/helpers/in-memory-approval-daemon';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ApprovalPromptDecision,
  ApprovalRequestEvent,
} from '@canopy/desktop-shared/types';
import type { ApprovalRevalidation } from '@canopy/core-runtime/node/agent/approvals';
import type { CoreOperationAdapter } from '../../canopy-runtime/core-operation-adapter';
import { createCoreOperationAdapter } from '../../../__tests__/local-core-operation-adapter';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import {
  beginChatTurnRun,
  type BeginChatTurnRunRequest,
} from '../../agent-runs/turn-runs';
import {
  getDesktopChatWaits,
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import {
  createPendingRequest,
  resolveRequest,
} from '../../mcp/pending-requests';
import { installQuestionTurnWaits } from '../../chat-questions/question-turn-waits';
import { installApprovalTurnWaits } from '../approval-turn-waits';
import {
  hasPendingApprovalForSession,
  rejectAllApprovalsForSession,
  resetPendingApprovalsForTests,
  resolveApproval,
} from '../pending-approvals';
import * as claudeSession from '@canopy/desktop-shared/node/agent/providers/claude/claude-session';
import * as sessionManager from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  buildSessionKey,
  markTurnActive,
  markTurnIdle,
  registerSession,
  releaseIdleClaudeSessionsForMemoryPressure,
  unregisterSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  agentSessionHostPort,
  agentSessionRuntime,
  configureAgentSessionHostPort,
  resetAgentSessionHostPortForTests,
  type AgentSession,
  type AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import { cancelChatTurnPreparations } from '../../lib/chat-turn-preparation';
import { updateOrgGatewayModelCatalog } from '../../lib/model-config';
import { applyEnforcedSettings } from '../../services/org-enforced-settings';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { WorkerAgentTurnRunResult } from '@canopy/protocol/canopy-core';
import * as servedTurn from '../../agent-runs/served-turn';
import {
  StagedAgentRun,
  discardStagedAgentRun,
} from '../../agent-runs/staged-agent-run';
import {
  approvalModeHandle,
  desktopTurnControlWorker,
} from '../../agent-runs/turn-control-worker';
import {
  buildSessionKey as buildStopKey,
  cancelActiveChatTurn as stopActiveChatTurn,
  requestChatTurnCancel as requestChatTurnStop,
} from '../../agent-runs/turn-stop-client';
import {
  captureClaudeStopFence as captureStopFence,
  interruptClaudeSessionForStop as interruptForStop,
  isClaudeStopFenceCurrent as isStopFenceCurrent,
} from '../../agent-runs/turn-stop-fence';
import * as turnWorkerHost from '../../agent-runs/turn-worker-host';
import {
  desktopTurnWorker,
  servedTurnRun,
  stageTurn,
} from '../../agent-runs/turn-worker-host';
import { sharedApprovalDaemon } from '../../__tests__/helpers/in-memory-approval-daemon';
import { registerDaemonAgentTurnRouteSuite } from '../../canopy-runtime/__tests__/daemon-agent-turn-route-suite';
import {
  ApprovalRequestEndedError,
  requestApprovalDecision,
} from '../prompt-bridge';

// The production core-daemon approval module behind main's route, in-process:
// only the transport is replaced (CAN-9909).
jest.mock(
  '../../canopy-runtime/daemon-approval-pending-route',
  (): unknown =>
    jest
      .requireActual<
        typeof InMemoryApprovalDaemonModule
      >('../../__tests__/helpers/in-memory-approval-daemon')
      .sharedApprovalDaemon().route,
);
jest.mock('../../canopy-runtime/chat-turn-stop', () => ({
  stopChatTurnExactly: jest.fn(() => Promise.resolve(null)),
}));
jest.mock('../../lib/chat-turn-cancel', () => ({
  cancelChatTurn: jest.fn(() => Promise.resolve({ outcome: 'interrupted' })),
  captureChatTurnStop: jest.fn(),
  captureChatTurnStopsForChat: jest.fn(() => []),
  adoptPreparingSendSession: jest.fn((context: unknown) => context),
  isChatTurnStopCurrent: jest.fn(() => true),
}));
jest.mock('../../services/chat-queue-service', () => ({
  getChatQueueService: (): object => ({
    onTurnTerminal: jest.fn(),
    releaseAuthenticationPauseForStop: jest.fn(),
  }),
}));
jest.mock('../../services/chat-state-service', () => ({
  getChatStateService: (): object => ({
    ingestProviderEvent: jest.fn(() => Promise.resolve()),
    getCompatibilityArchives: jest.fn(() => Promise.resolve({ archived: [] })),
  }),
}));
jest.mock('../../observability/ingest', (): unknown => ({
  ...jest.requireActual<object>('../../observability/ingest'),
  getExecutionObservabilityIngest: (): object => ({
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
    recordSessionDiagnostic: jest.fn(),
    interruptMatchingEntries: jest.fn(),
  }),
}));
jest.mock('../../services/attention-tracker', (): unknown => ({
  getAttentionTracker: (): object => ({ mark: jest.fn(), clear: jest.fn() }),
}));

const scope = { workspaceId: 'ws', worktreeId: 'wt', chatId: 'chat' };
const IDENTITY = { projectId: 'ws', worktreeId: 'wt', chatId: 'chat' };
const SESSION = 'session';
const request: BeginChatTurnRunRequest = {
  scope,
  turnId: 'message',
  eventNamespace: 'initial',
  providerId: 'claude',
  model: 'model',
  initiationSource: 'user',
};
const ALLOW: ApprovalPromptDecision = { behavior: 'allow', scope: 'once' };
const DENY: ApprovalPromptDecision = { behavior: 'deny', scope: 'once' };

const send = jest.fn<void, [string, ...unknown[]]>();
const commitTurnPause = jest.fn<Promise<void>, [object]>();
const window = {
  isDestroyed: (): boolean => false,
  webContents: {
    id: 7,
    isDestroyed: (): boolean => false,
    isCrashed: (): boolean => false,
    send,
    mainFrame: { detached: false, isDestroyed: (): boolean => false },
  },
};
const responder = { id: 'webcontents:7', owners: [window.webContents] };

let root: string;
let operations: CoreOperationAdapter;
let runtime: DesktopCanopyDispatcher;
let seen: string[];
beforeEach(() => {
  send.mockClear();
  commitTurnPause.mockReset().mockResolvedValue(undefined);
  resetDesktopChatWaitsForTest();
  setDesktopChatWaitPresence({
    getMainWindow: () => window,
    remoteControllerAttached: () => false,
  });
  root = mkdtempSync(join(tmpdir(), 'approval-turn-waits-'));
  operations = createCoreOperationAdapter({
    ledgerPath: () => join(root, 'ledger.sqlite'),
  });
  runtime = createDesktopRuntime({
    operationAdapter: operations,
    shutdownTimeoutMs: 25,
  });
  // Approvals no longer open on this lifecycle; installing its bridge proves
  // each daemon-held wait still reaches the turn run exactly once.
  installApprovalTurnWaits(getDesktopChatWaits(), commitTurnPause);
  seen = [];
  runtime.chatTurnRuns.observeWaits({
    opened: (_run, wait) => seen.push(`opened:${wait.waitId}:${wait.waitKind}`),
    resolved: (_run, wait) =>
      seen.push(`resolved:${wait.waitId}:${wait.resolution}`),
  });
});
afterEach(async () => {
  resetPendingApprovalsForTests();
  sharedApprovalDaemon().disconnect();
  setDesktopChatWaitPresence(null);
  await runtime.shutdown();
  rmSync(root, { recursive: true, force: true });
});

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
}

async function liveRun(): Promise<
  Awaited<ReturnType<typeof beginChatTurnRun>>
> {
  const run = await beginChatTurnRun(request);
  // The worker has taken the run once its first launch executes.
  await run.execute(() => undefined);
  return run;
}

async function parentStatus(): Promise<string | undefined> {
  const { items } = await operations.service.list({ limit: 20 });
  return items.find((item) => item.kind === 'core.chat.turn.run')?.status;
}

function cards(): ApprovalRequestEvent[] {
  return send.mock.calls
    .filter(([channel]) => channel === 'approval:request')
    .map(([, payload]) => payload as ApprovalRequestEvent);
}

function approve(
  options: {
    sessionKey?: string;
    timeoutMs?: number;
    event?: Partial<ApprovalRequestEvent>;
  } = {},
): ReturnType<typeof requestApprovalDecision> {
  return requestApprovalDecision({
    sessionKey: options.sessionKey ?? SESSION,
    event: {
      ...IDENTITY,
      provider: 'claude',
      title: 'Run ls',
      details: { kind: 'tool', toolName: 'Bash' },
      ...options.event,
    },
    getWindow: () => window,
    revalidate: (): Promise<ApprovalRevalidation> => Promise.resolve('prompt'),
    ...(options.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  });
}

function answer(
  card: ApprovalRequestEvent,
  decision: ApprovalPromptDecision,
): Promise<boolean> {
  return resolveApproval(
    card.requestId,
    decision,
    responder,
    IDENTITY,
    card.policyRevision,
  );
}

it("an approval wait opens and resolves one wait on the chat's turn run", async () => {
  const run = await liveRun();
  const decision = approve();
  await until(() => cards().length === 1);
  const [card] = cards();
  if (!card) throw new Error('no card');
  await until(() => seen.length === 1);
  expect(seen).toEqual([`opened:${card.requestId}:approval`]);
  expect(await parentStatus()).toBe('running');

  await expect(answer(card, ALLOW)).resolves.toBe(true);
  await expect(decision).resolves.toMatchObject({
    kind: 'decision',
    decision: ALLOW,
  });
  await until(() => seen.length === 2);
  expect(seen).toEqual([
    `opened:${card.requestId}:approval`,
    `resolved:${card.requestId}:answered`,
  ]);
  expect(await parentStatus()).toBe('running');
  run.settle('completed');
});

it('a denied, cancelled or expired approval resolves as answered, cancelled and expired', async () => {
  const run = await liveRun();
  const denied = approve();
  const cancelled = approve({ sessionKey: 'cancelled-session' });
  const expired = approve({ sessionKey: 'expired-session', timeoutMs: 50 });
  await until(() => cards().length === 3);
  const [deniedCard, cancelledCard, expiredCard] = cards();
  if (!deniedCard || !cancelledCard || !expiredCard) {
    throw new Error('missing cards');
  }
  await expect(answer(deniedCard, DENY)).resolves.toBe(true);
  rejectAllApprovalsForSession('cancelled-session');
  await expect(denied).resolves.toMatchObject({ decision: DENY });
  await expect(cancelled).rejects.toBeInstanceOf(ApprovalRequestEndedError);
  await expect(expired).rejects.toThrow('approval_timeout');
  await until(() => seen.length === 6);
  expect(seen.filter((entry) => entry.startsWith('resolved:'))).toEqual(
    expect.arrayContaining([
      `resolved:${deniedCard.requestId}:answered`,
      `resolved:${cancelledCard.requestId}:cancelled`,
      `resolved:${expiredCard.requestId}:expired`,
    ]),
  );
  run.settle('completed');
});

// CAN-9963: the Bot window alone gets a Bot's card; the turn's pause is how
// the sidebar's window knows the Bot is blocked.
it("a waiting card pauses its chat's turn until it is answered", async () => {
  commitTurnPause.mockRejectedValueOnce(new Error('no tab'));
  const unrecorded = approve();
  await until(() => cards().length === 1);
  const [unrecordedCard] = cards();
  if (!unrecordedCard) throw new Error('no card');
  await answer(unrecordedCard, ALLOW);
  // A pause that can't be recorded never decides the card.
  await expect(unrecorded).resolves.toMatchObject({ decision: ALLOW });
  await until(() => commitTurnPause.mock.calls.length === 2);

  // Recorded before the card shows, released before the decision returns.
  const order: string[] = [];
  send.mockImplementation((channel) => void order.push(channel));
  commitTurnPause.mockImplementation(async (pause) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push(String(Reflect.get(pause, 'type')));
  });
  const before = cards().length;
  const ordered = approve();
  await until(() => cards().length > before);
  const orderedCard = cards().at(-1);
  if (!orderedCard) throw new Error('no card');
  await answer(orderedCard, ALLOW);
  await ordered;
  expect(order.slice(0, 2)).toEqual(['PauseOpened', 'approval:request']);
  expect(order.at(-1)).toBe('PauseClosed');
  send.mockClear();
  send.mockImplementation(() => undefined);

  commitTurnPause.mockReset().mockResolvedValue(undefined);
  const named = approve({ event: { timerPauseOwnerId: 'approval:service' } });
  const outside = approve({ event: { surface: 'non-chat' } });
  const waiting = approve();
  await until(() => cards().length === 3);
  await until(() => commitTurnPause.mock.calls.length === 1);
  const card = cards().find(
    (sent) =>
      sent.timerPauseOwnerId === undefined && sent.surface === undefined,
  );
  if (!card) throw new Error('no card');
  const pause = {
    ...IDENTITY,
    ownerKind: 'approval',
    ownerId: `approval:${card.requestId}`,
  };
  expect(commitTurnPause.mock.calls).toEqual([
    [{ ...pause, type: 'PauseOpened' }],
  ]);
  for (const sent of cards()) await answer(sent, DENY);
  await Promise.all([named, outside, waiting]);
  await until(() => commitTurnPause.mock.calls.length === 2);
  expect(commitTurnPause.mock.calls).toEqual([
    [{ ...pause, type: 'PauseOpened' }],
    [{ ...pause, type: 'PauseClosed' }],
  ]);
});

it('only approval waits reach this bridge', async () => {
  // The runtime also reports question waits (CAN-4128); this covers the
  // approval bridge alone.
  installQuestionTurnWaits(getDesktopChatWaits())();
  const run = await liveRun();
  const answers = createPendingRequest('q-1', 'session', {
    scope: IDENTITY,
  });
  resolveRequest('q-1', [{ question: 'Pick one', selectedOptions: ['A'] }]);
  await answers;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(seen).toEqual([]);
  run.settle('completed');
});

it('with no live turn run the approval is unaffected', async () => {
  const decision = approve();
  await until(() => cards().length === 1);
  const [card] = cards();
  if (!card) throw new Error('no card');
  expect(hasPendingApprovalForSession(SESSION)).toBe(true);
  await expect(answer(card, ALLOW)).resolves.toBe(true);
  await expect(decision).resolves.toMatchObject({ decision: ALLOW });
  expect(seen).toEqual([]);
});

describe('turn control on the worker (CAN-9115)', () => {
  const setApprovalMode = jest.fn<Promise<void>, [ApprovalMode]>(() =>
    Promise.resolve(),
  );
  const session: Pick<AgentSession, 'setApprovalMode'> = { setApprovalMode };
  const spies: jest.SpyInstance[] = [];
  beforeEach(() => {
    setApprovalMode.mockClear();
    spies.push(
      jest
        .spyOn(agentSessionRuntime(), 'getSession')
        .mockReturnValue(session as AgentSession),
    );
  });
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  async function controls(): Promise<
    { kind: string; status: string; parentOperationId?: string | null }[]
  > {
    const { items } = await operations.service.list({ limit: 50 });
    return items.filter((item) => item.kind === 'worker.agent.turn.control');
  }

  async function recordedControls(
    count: number,
  ): Promise<{ kind: string; status: string }[]> {
    let recorded = await controls();
    for (
      let attempt = 0;
      attempt < 200 && recorded.length < count;
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      recorded = await controls();
    }
    return recorded;
  }

  function poolStops(): {
    active: jest.SpyInstance;
    request: jest.SpyInstance;
  } {
    const active = jest
      .spyOn(agentSessionRuntime(), 'cancelActiveChatTurn')
      .mockReturnValue(true);
    const request = jest
      .spyOn(agentSessionRuntime(), 'requestChatTurnCancel')
      .mockReturnValue(undefined);
    spies.push(active, request);
    return { active, request };
  }

  it('a live approval-mode change is a turn control recorded on the run', async () => {
    const run = await liveRun();
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    await handle.setApprovalMode('ask');
    expect(setApprovalMode).toHaveBeenCalledWith('ask');
    const recorded = await controls();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ status: 'completed' });
    run.settle('completed');
  });

  it('an older approval revision than the run applied is refused', async () => {
    const run = await liveRun();
    const first = runtime.chatTurnRuns.control(
      run.turnRunId,
      { kind: 'approvalMode', mode: 'auto', authorityRevision: 5 },
      'first',
    );
    expect((await first)?.operation.status).toBe('completed');
    const stale = runtime.chatTurnRuns.control(
      run.turnRunId,
      { kind: 'approvalMode', mode: 'full-access', authorityRevision: 4 },
      'stale',
    );
    expect(await stale).toMatchObject({
      operation: {
        status: 'failed',
        error: { code: 'worker.agent.controlRevisionStale' },
      },
    });
    expect(setApprovalMode.mock.calls).toEqual([['auto']]);
    run.settle('completed');
  });

  it('a slower older approval revision never commits over a newer one', async () => {
    const run = await liveRun();
    let release: () => void = () => undefined;
    setApprovalMode.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const older = runtime.chatTurnRuns.control(
      run.turnRunId,
      { kind: 'approvalMode', mode: 'ask', authorityRevision: 5 },
      'older',
    );
    for (
      let attempt = 0;
      attempt < 200 && setApprovalMode.mock.calls.length < 1;
      attempt += 1
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = runtime.chatTurnRuns.control(
      run.turnRunId,
      { kind: 'approvalMode', mode: 'auto', authorityRevision: 6 },
      'newer',
    );
    for (
      let attempt = 0;
      attempt < 40 && setApprovalMode.mock.calls.length < 2;
      attempt += 1
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    expect((await older)?.operation.status).toBe('completed');
    expect((await newer)?.operation.status).toBe('completed');
    const stale = runtime.chatTurnRuns.control(
      run.turnRunId,
      { kind: 'approvalMode', mode: 'full-access', authorityRevision: 5 },
      'stale',
    );
    expect(await stale).toMatchObject({
      operation: {
        status: 'failed',
        error: { code: 'worker.agent.controlRevisionStale' },
      },
    });
    expect(setApprovalMode.mock.calls).toEqual([['ask'], ['auto']]);
    run.settle('completed');
  });

  it('an approval-mode change whose run settles before the worker takes it applies to the idle session', async () => {
    const run = await liveRun();
    spies.push(
      jest.spyOn(turnWorkerHost, 'servedTurnRun').mockReturnValue(undefined),
    );
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    await handle.setApprovalMode('ask');
    expect(setApprovalMode.mock.calls).toEqual([['ask']]);
    run.settle('completed');
  });

  it('an older approval-mode change that falls back to the idle session late never lands over a newer one', async () => {
    const run = await liveRun();
    spies.push(
      jest.spyOn(turnWorkerHost, 'servedTurnRun').mockReturnValue(undefined),
    );
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    const older = handle.setApprovalMode('full-access');
    spies.push(
      jest
        .spyOn(turnWorkerHost, 'servedTurnRunIdForChat')
        .mockReturnValue(undefined),
    );
    const newer = handle.setApprovalMode('ask');
    await newer;
    await older;
    expect(setApprovalMode.mock.calls).toEqual([['ask']]);
    run.settle('completed');
  });

  it('a guarded approval-mode change queued on a live run is refused where it applies once its guard fails (CAN-9909)', async () => {
    const run = await liveRun();
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    let release: () => void = () => undefined;
    setApprovalMode.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const earlier = handle.setApprovalMode('ask');
    for (
      let attempt = 0;
      attempt < 200 && setApprovalMode.mock.calls.length < 1;
      attempt += 1
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    let paired = true;
    const widening = handle.setApprovalMode('full-access', () => paired);
    const widened = widening.then(
      () => 'applied',
      () => 'refused',
    );
    expect(await recordedControls(2)).toHaveLength(2);
    // The remote controller unpairs while the widening waits in the run's
    // queue behind the earlier change.
    paired = false;
    release();
    await earlier;
    expect(await widened).toBe('refused');
    expect(setApprovalMode.mock.calls).toEqual([['ask']]);
    run.settle('completed');
  });

  it('a guarded approval-mode change queued on a live run is refused on a replacement session once its guard fails (CAN-9909)', async () => {
    const run = await liveRun();
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    let release: () => void = () => undefined;
    setApprovalMode.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const earlier = handle.setApprovalMode('ask');
    for (
      let attempt = 0;
      attempt < 200 && setApprovalMode.mock.calls.length < 1;
      attempt += 1
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    let paired = true;
    const widening = handle.setApprovalMode('full-access', () => paired);
    const widened = widening.then(
      () => 'applied',
      () => 'refused',
    );
    expect(await recordedControls(2)).toHaveLength(2);
    // Replace the chat's provider session and unpair while the widening waits
    // in the run's queue behind the earlier change.
    const replacementSetApprovalMode = jest.fn(() => Promise.resolve());
    const replacementSession: Pick<AgentSession, 'setApprovalMode'> = {
      setApprovalMode: replacementSetApprovalMode,
    };
    spies.push(
      jest
        .spyOn(agentSessionRuntime(), 'getSession')
        .mockReturnValue(replacementSession as AgentSession),
    );
    paired = false;
    release();
    await earlier;
    expect(await widened).toBe('refused');
    expect(replacementSetApprovalMode).not.toHaveBeenCalled();
    expect(setApprovalMode.mock.calls).toEqual([['ask']]);
    run.settle('completed');
  });

  it('an approval-mode change whose run ended while its provider session was replaced never lands on the replacement (CAN-9909)', async () => {
    const run = await liveRun();
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    let release: () => void = () => undefined;
    setApprovalMode.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const earlier = handle.setApprovalMode('ask');
    for (
      let attempt = 0;
      attempt < 200 && setApprovalMode.mock.calls.length < 1;
      attempt += 1
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    const widening = handle.setApprovalMode('full-access');
    expect(await recordedControls(2)).toHaveLength(2);
    // A restriction destroys the provider session and a replacement opens,
    // seeded from the saved mode; the run is gone when the widening runs.
    const replacementSetApprovalMode = jest.fn(() => Promise.resolve());
    const replacementSession: Pick<AgentSession, 'setApprovalMode'> = {
      setApprovalMode: replacementSetApprovalMode,
    };
    spies.push(
      jest
        .spyOn(agentSessionRuntime(), 'getSession')
        .mockReturnValue(replacementSession as AgentSession),
      jest.spyOn(turnWorkerHost, 'servedTurnRun').mockReturnValue(undefined),
    );
    release();
    await earlier;
    await widening;
    expect(replacementSetApprovalMode).not.toHaveBeenCalled();
    expect(setApprovalMode.mock.calls).toEqual([['ask']]);
    run.settle('completed');
  });

  it('a guarded approval-mode change that falls back to the idle session is refused once its guard fails (CAN-9909)', async () => {
    const run = await liveRun();
    spies.push(
      jest.spyOn(turnWorkerHost, 'servedTurnRun').mockReturnValue(undefined),
    );
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    await expect(
      handle.setApprovalMode('full-access', () => false),
    ).rejects.toThrow('Remote pairing ended');
    expect(setApprovalMode).not.toHaveBeenCalled();
    run.settle('completed');
  });

  it('an interrupt the session cannot apply is refused, never reported done', async () => {
    const run = await liveRun();
    const interrupted = runtime.chatTurnRuns.control(
      run.turnRunId,
      { kind: 'interrupt' },
      'interrupt-unsupported',
    );
    expect(await interrupted).toMatchObject({
      operation: {
        status: 'failed',
        error: { code: 'worker.agent.steeringUnavailable' },
      },
    });
    run.settle('completed');
  });

  it('an interrupt on a session without a pending sweep cancels the turn', async () => {
    const run = await liveRun();
    const cancel = jest.fn(() => Promise.resolve());
    const cancellable: Pick<AgentSession, 'setApprovalMode' | 'cancel'> = {
      setApprovalMode,
      cancel,
    };
    spies.push(
      jest
        .spyOn(agentSessionRuntime(), 'getSession')
        .mockReturnValue(cancellable as AgentSession),
    );
    const interrupted = runtime.chatTurnRuns.control(
      run.turnRunId,
      { kind: 'interrupt' },
      'interrupt-cancel',
    );
    expect((await interrupted)?.operation.status).toBe('completed');
    expect(cancel).toHaveBeenCalledTimes(1);
    run.settle('completed');
  });

  it('an interrupt the session supports runs its pending sweep', async () => {
    const run = await liveRun();
    const interruptWithPendingSweep = jest.fn(() => Promise.resolve());
    const interruptible: Pick<
      AgentSession,
      | 'setApprovalMode'
      | 'interruptWithPendingSweep'
      | 'getSteeringCapabilities'
    > = {
      setApprovalMode,
      interruptWithPendingSweep,
      getSteeringCapabilities: () => ({
        provider: 'codex',
        generation: 'g1',
        steer: true,
        withdraw: true,
        interrupt: true,
      }),
    };
    spies.push(
      jest
        .spyOn(agentSessionRuntime(), 'getSession')
        .mockReturnValue(interruptible as AgentSession),
    );
    const interrupted = runtime.chatTurnRuns.control(
      run.turnRunId,
      { kind: 'interrupt' },
      'interrupt-supported',
    );
    expect((await interrupted)?.operation.status).toBe('completed');
    expect(interruptWithPendingSweep).toHaveBeenCalledTimes(1);
    run.settle('completed');
  });

  it('an approval-mode change with no turn run applies to the idle session and records nothing', async () => {
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    await handle.setApprovalMode('ask');
    expect(setApprovalMode).toHaveBeenCalledWith('ask');
    expect(await controls()).toEqual([]);
  });

  it("an exact-turn Stop applies at once and is recorded on the chat's run", async () => {
    const run = await liveRun();
    const { active } = poolStops();
    const key = buildStopKey('ws', 'wt', 'chat');
    expect(stopActiveChatTurn(key, 'message')).toBe(true);
    expect(active).toHaveBeenCalledWith(
      sessionManager.buildSessionKey('ws', 'wt', 'chat'),
      'message',
    );
    expect(await recordedControls(1)).toHaveLength(1);
    run.settle('completed');
  });

  // CAN-9909: the production worker adapter (no `loadRuns`) keeps a turn main
  // staged on its own worker; it is never forwarded to core-daemon.
  it('a hook turn main staged runs on its worker and its Stop applies there', async () => {
    const run = await beginChatTurnRun({
      ...request,
      initiationSource: 'hook',
    });
    await run.execute(() => undefined);
    const { active } = poolStops();
    expect(
      stopActiveChatTurn(buildStopKey('ws', 'wt', 'chat'), 'message'),
    ).toBe(true);
    expect(active).toHaveBeenCalledWith(
      sessionManager.buildSessionKey('ws', 'wt', 'chat'),
      'message',
    );
    const recorded = await recordedControls(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ status: 'completed' });
    run.settle('completed');
  });

  it('a Stop naming input the provider picked up stops that turn, though the run keeps its first id', async () => {
    const run = await liveRun();
    const { active } = poolStops();
    expect(
      stopActiveChatTurn(buildStopKey('ws', 'wt', 'chat'), 'picked-up'),
    ).toBe(true);
    expect(active).toHaveBeenCalledWith(
      sessionManager.buildSessionKey('ws', 'wt', 'chat'),
      'picked-up',
    );
    expect(await recordedControls(1)).toHaveLength(1);
    run.settle('completed');
  });

  it('a Stop with no live run applies as today and records no turn control', async () => {
    const { request } = poolStops();
    requestChatTurnStop(buildStopKey('ws', 'wt', 'chat'), 'message');
    expect(request).toHaveBeenCalledWith(
      sessionManager.buildSessionKey('ws', 'wt', 'chat'),
      'message',
    );
    expect(await controls()).toEqual([]);
  });

  it("a stop fence captured before the provider process was replaced never stops the new process's turn", async () => {
    let processOwner = Symbol('first process');
    const captured: claudeSession.ClaudeStopFence[] = [];
    const interrupt = jest
      .spyOn(claudeSession, 'interruptClaudeSessionForStop')
      .mockImplementation((_session, fence) =>
        Promise.resolve(
          fence
            ? { outcome: 'interrupted' as const, fence }
            : { outcome: 'not-native-claude' as const },
        ),
      );
    spies.push(
      jest
        .spyOn(claudeSession, 'captureClaudeStopFence')
        .mockImplementation(() => {
          const fence = {
            processOwner,
            turnId: 'turn',
            userMessageId: 'message',
            turnEpoch: 1,
          };
          captured.push(fence);
          return fence;
        }),
      jest
        .spyOn(claudeSession, 'isClaudeStopFenceCurrent')
        .mockImplementation(
          (_session, fence) => fence.processOwner === processOwner,
        ),
      interrupt,
    );
    const stopSession = session as AgentSession;
    const before = captureStopFence(stopSession);
    if (!before) throw new Error('no fence');
    expect(before.processOwner).not.toBe(processOwner);
    expect(isStopFenceCurrent(stopSession, before)).toBe(true);

    processOwner = Symbol('replacement process');
    const after = captureStopFence(stopSession);
    if (!after) throw new Error('no fence');
    expect(after).toMatchObject({
      turnId: before.turnId,
      userMessageId: before.userMessageId,
      turnEpoch: before.turnEpoch,
    });
    expect(isStopFenceCurrent(stopSession, before)).toBe(false);
    expect(isStopFenceCurrent(stopSession, after)).toBe(true);

    await interruptForStop(stopSession, before);
    expect(interrupt).toHaveBeenLastCalledWith(stopSession, captured[0]);
  });

  it('a Stop after staging and before the worker takes the run settles it cancelled before anything is sent', async () => {
    const { request } = poolStops();
    const staged = new StagedAgentRun({ kind: 'turn', runId: 'staged-run' });
    const acquire = jest.fn();
    const pending = staged.execute(acquire);
    const turnRunId = 'staged-run';
    const sendGuard = new AbortController();
    let settle: (result: WorkerAgentTurnRunResult) => void = () => undefined;
    const settlement = new Promise<WorkerAgentTurnRunResult>((resolve) => {
      settle = resolve;
    });
    const stop = jest.fn((): Promise<void> => {
      sendGuard.abort();
      settle({ turnRunId, eventCount: 0, status: 'cancelled' });
      return Promise.resolve();
    });
    stageTurn(turnRunId, {
      run: staged,
      served: { scope, turnId: 'message' },
      attach: () => undefined,
      settlement,
      stop,
    });
    try {
      await expect(
        desktopTurnControlWorker.control(
          { turnRunId, control: { kind: 'stop', userMessageId: 'message' } },
          new AbortController().signal,
        ),
      ).resolves.toEqual({ kind: 'stop', outcome: 'stop_requested' });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(sendGuard.signal.aborted).toBe(true);
      await expect(settlement).resolves.toMatchObject({ status: 'cancelled' });
      expect(request).not.toHaveBeenCalled();
      await until(() => servedTurnRun(turnRunId) === undefined);
      expect(servedTurnRun(turnRunId)).toBeUndefined();
      // The core's run dispatch arriving after the Stop never takes the run:
      // no session is acquired or resumed.
      await expect(
        desktopTurnWorker.run(
          {
            turnRunId,
            scope,
            turnId: 'message',
            eventNamespace: 'initial',
            providerId: 'claude',
            model: null,
            materializationId: null,
          },
          new AbortController().signal,
          () => Promise.resolve(),
        ),
      ).resolves.toMatchObject({ status: 'cancelled' });
      expect(staged.taken).toBe(false);
      await expect(pending).rejects.toThrow();
      expect(acquire).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      discardStagedAgentRun(turnRunId);
    }
  });

  it('a control for a run this runtime does not hold is not sent', () => {
    expect(
      runtime.chatTurnRuns.control(
        'unknown-run',
        { kind: 'interrupt' },
        'unknown',
      ),
    ).toBeNull();
  });
});

describe("worker.agent.turn.run holds its chat's idle session (CAN-9954)", () => {
  const key = buildSessionKey('ws', 'wt', 'chat');

  beforeEach(() => {
    // The release's quiet periods run on this clock; run dispatch stays real.
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'performance'],
    });
  });
  afterEach(() => {
    unregisterSession(key);
    jest.useRealTimers();
  });

  /** A registered session that has been idle for a minute. */
  async function idleSession(): Promise<{
    session: AgentSession;
    delivered: string[];
  }> {
    const delivered: string[] = [];
    let disposed = false;
    const fake: Partial<AgentSession> = {
      isDisposed: () => disposed,
      // As every provider does: a disposed session takes the text without an
      // error, and nothing ever reads it.
      sendMessage: (text) => {
        if (!disposed) delivered.push(text);
      },
      destroy: async (): Promise<void> => {
        disposed = true;
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      setApprovalMode: () => Promise.resolve(),
    };
    const session = fake as AgentSession;
    registerSession(key, session, new AbortController(), 'claude');
    await jest.advanceTimersByTimeAsync(60_000);
    return { session, delivered };
  }

  /** Critical memory pressure, then long enough for a release to finish. */
  async function memoryPressure(): Promise<void> {
    releaseIdleClaudeSessionsForMemoryPressure();
    await jest.advanceTimersByTimeAsync(120_000);
    await settleImmediates();
  }

  async function settleImmediates(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
  }

  it.each([
    ['while the turn is prepared', false],
    ['just before the turn starts', true],
  ])(
    'a release requested %s leaves the session to the prompt, and takes it once the turn has ended',
    async (_when, requestedBefore) => {
      const { session, delivered } = await idleSession();
      if (requestedBefore)
        expect(releaseIdleClaudeSessionsForMemoryPressure()).toBe(1);
      const run = await beginChatTurnRun(request);
      const acquired = await run.execute(() => session);
      await memoryPressure();
      run.executeSync(() => acquired.sendMessage('prompt'));
      run.accepted();
      expect(session.isDisposed?.()).toBe(false);
      expect(delivered).toEqual(['prompt']);

      // The provider may still await work between taking the prompt and
      // starting its turn.
      await memoryPressure();
      expect(session.isDisposed?.()).toBe(false);

      // The run is still live here: activation alone ends the hold.
      markTurnActive(key, request.turnId);
      markTurnIdle(key);
      await jest.advanceTimersByTimeAsync(60_000);
      await memoryPressure();
      expect(session.isDisposed?.()).toBe(true);
      expect(delivered).toEqual(['prompt']);
      run.settle('completed');
    },
  );

  it('a turn abandoned before its send frees the session', async () => {
    const { session } = await idleSession();
    const run = await beginChatTurnRun(request);
    await run.execute(() => session);
    run.abandon(new Error('refused'));
    await settleImmediates();
    await memoryPressure();
    expect(session.isDisposed?.()).toBe(true);
  });

  it('a turn the worker serves from its launch holds the session too', async () => {
    const { session, delivered } = await idleSession();
    jest
      .spyOn(runtime.chatTurnRuns, 'servingFor')
      .mockReturnValue({ hostMembers: {} });
    const serve = jest
      .spyOn(servedTurn, 'serveTurn')
      .mockImplementation(async (params, _members, _host, _signal, sink) => {
        await memoryPressure();
        session.sendMessage('prompt');
        await sink({
          kind: 'accepted',
          turnRunId: params.turnRunId,
          sequence: 0,
        });
        return {
          status: 'completed',
          turnRunId: params.turnRunId,
          eventCount: 1,
        };
      });
    try {
      await desktopTurnWorker.run(
        {
          turnRunId: 'served-run',
          scope,
          turnId: request.turnId,
          eventNamespace: request.eventNamespace,
          providerId: request.providerId,
          model: request.model,
          materializationId: null,
        },
        new AbortController().signal,
        () => Promise.resolve(),
      );
    } finally {
      serve.mockRestore();
    }
    expect(delivered).toEqual(['prompt']);
    await memoryPressure();
    expect(session.isDisposed?.()).toBe(true);
  });
});

describe('a policy or AI gateway change while a turn is prepared (CAN-9961)', () => {
  const key = buildSessionKey('ws', 'wt', 'chat');
  const ORG = '11111111-1111-4111-8111-111111111111';
  const MODEL = `gw-model@${ORG}`;
  const gatewayModel = {
    id: 'gw-model',
    gatewayId: 'vendor/model',
    label: 'Gateway model',
    harness: 'claude' as const,
    contextWindow: 200_000,
    supportedThinkingLevels: [],
    toolSchemaProfile: 'standard' as const,
  };

  /** Every session the provider created: the route it captured, and its prompts. */
  let created: Array<{
    route: string;
    delivered: string[];
    session: AgentSession;
  }>;
  /** The route a session captures when it is created. */
  let route: string;
  /** Runs inside the provider's creation, before the session registers. */
  let whileCreating: () => void;
  let realHost: ReturnType<typeof agentSessionHostPort>;

  beforeEach(() => {
    created = [];
    route = 'old';
    whileCreating = (): void => undefined;
    realHost = agentSessionHostPort();
    const overrides = {
      ensureProviderAuthBaselineForSession: (): Promise<void> =>
        Promise.resolve(),
      isModelBlockedByStoredPolicy: (): Promise<boolean> =>
        Promise.resolve(false),
      assertTurnModelGatewayRoute: (): Promise<void> => Promise.resolve(),
      previewAccountProxySessionRoute: (): Promise<boolean> =>
        Promise.resolve(false),
      workerProviderRuntimeFor: (): Promise<object> =>
        Promise.resolve({
          providerFor: () => ({
            createSession: (): AgentSession => {
              const captured = route;
              whileCreating();
              const delivered: string[] = [];
              let disposed = false;
              const fake: Partial<AgentSession> = {
                isDisposed: () => disposed,
                // As every provider does: a disposed session takes the text
                // without an error, and nothing ever reads it.
                sendMessage: (text) => {
                  if (!disposed) delivered.push(text);
                },
                destroy: async (): Promise<void> => {
                  disposed = true;
                  await new Promise<void>((resolve) => setImmediate(resolve));
                },
                setApprovalMode: () => Promise.resolve(),
              };
              const session = fake as AgentSession;
              registerSession(key, session, new AbortController(), 'claude');
              created.push({ route: captured, delivered, session });
              return session;
            },
          }),
        }),
    };
    resetAgentSessionHostPortForTests();
    configureAgentSessionHostPort(
      Object.create(
        realHost,
        Object.getOwnPropertyDescriptors(overrides),
      ) as typeof realHost,
    );
    updateOrgGatewayModelCatalog([
      {
        organizationId: ORG,
        organizationName: 'Org',
        baseUrl: 'https://gateway.example',
        promptCachePassthrough: false,
        models: [gatewayModel],
      },
    ]);
  });
  afterEach(() => {
    unregisterSession(key);
    updateOrgGatewayModelCatalog([]);
    resetAgentSessionHostPortForTests();
    configureAgentSessionHostPort(realHost);
  });

  const options: AgentSessionOptions = {
    cwd: '/workspace',
    projectId: 'ws',
    worktreeId: 'wt',
    chatId: 'chat',
    providerType: 'claude',
    executionHarness: 'claude',
    approvalMode: 'ask',
    model: MODEL,
  };
  type Run = Awaited<ReturnType<typeof beginChatTurnRun>>;
  const acquire = (run: Run): Promise<AgentSession> =>
    run.execute(() =>
      sessionManager.getOrCreateSession(options, () => undefined, {
        getWindow: () => null,
      } as unknown as Parameters<typeof sessionManager.getOrCreateSession>[2]),
    );
  /** What every staged dispatcher does with its session once it is set up. */
  async function handOver(run: Run, acquired: AgentSession): Promise<void> {
    let session = acquired;
    while (run.awaitsNewSession())
      session = await run.prepareAgain(() => acquire(run));
    run.executeSync(() => session.sendMessage('prompt'));
    run.accepted();
  }
  const sessions = (): unknown[] =>
    created.map((entry) => ({
      route: entry.route,
      delivered: entry.delivered,
      closed: entry.session.isDisposed?.(),
    }));
  const policyRefresh = (): Promise<void> =>
    sessionManager.invalidateSessionsForOrganizations('all-org-owned', 'test', {
      activeTurnPolicy: 'preserve',
    });
  const gatewayKeyChange = (): Promise<void> =>
    sessionManager.invalidateModelGatewaySessions(ORG, 'test', {
      activeTurnPolicy: 'preserve',
    });

  it.each([
    ['an organization policy refresh', policyRefresh],
    ['an AI gateway key change', gatewayKeyChange],
  ])(
    '%s sends the prompt once, on a new session that follows it',
    async (_name, refresh) => {
      const run = await beginChatTurnRun(request);
      const session = await acquire(run);
      route = 'new';
      await refresh();
      // Never closed under the turn, and never handed the prompt.
      expect(session.isDisposed?.()).toBe(false);
      expect(() =>
        run.executeSync(() => session.sendMessage('prompt')),
      ).toThrow('was not sent');
      await handOver(run, session);
      expect(sessions()).toEqual([
        { route: 'old', delivered: [], closed: true },
        { route: 'new', delivered: ['prompt'], closed: false },
      ]);

      // After the hand-off the turn keeps its session, whether or not the
      // provider has started it yet.
      await refresh();
      expect(created).toHaveLength(2);
      expect(created[1]?.session.isDisposed?.()).toBe(false);
      run.settle('completed');
    },
  );

  it('a session created while the policy changed is replaced, even though it registered after the sessions were judged', async () => {
    const run = await beginChatTurnRun(request);
    whileCreating = (): void => {
      whileCreating = (): void => undefined;
      sessionManager.beginSessionPolicyChange()();
      route = 'new';
    };
    const session = await acquire(run);
    await handOver(run, session);
    expect(sessions()).toEqual([
      { route: 'old', delivered: [], closed: true },
      { route: 'new', delivered: ['prompt'], closed: false },
    ]);
    run.settle('completed');
  });

  it('a change that does not reach this chat only has its session checked again', async () => {
    const run = await beginChatTurnRun(request);
    const session = await acquire(run);
    await sessionManager.invalidateModelGatewaySessions('other', 'test', {
      activeTurnPolicy: 'preserve',
    });
    expect(run.awaitsNewSession()).toBe(true);
    await handOver(run, session);
    expect(sessions()).toEqual([
      { route: 'old', delivered: ['prompt'], closed: false },
    ]);
    run.settle('completed');
  });

  it('a passive account confirmation keeps the session: it retires no route', async () => {
    const run = await beginChatTurnRun(request);
    const session = await acquire(run);
    await sessionManager.invalidateProviderAuthSessions('claude', 'test', {
      activeTurnPolicy: 'preserve',
      preservePreparingTurns: true,
    });
    expect(run.awaitsNewSession()).toBe(false);
    await handOver(run, session);
    expect(sessions()).toEqual([
      { route: 'old', delivered: ['prompt'], closed: false },
    ]);
    run.settle('completed');
  });

  it('a policy that keeps changing fails the turn after three more preparations, sending nothing', async () => {
    const run = await beginChatTurnRun(request);
    const session = await acquire(run);
    await policyRefresh();
    const sent = handOver(
      {
        ...run,
        prepareAgain: (prepare) =>
          run.prepareAgain(async () => {
            const prepared = await prepare();
            await policyRefresh();
            return prepared;
          }),
      },
      session,
    );
    await expect(sent).rejects.toThrow('was not sent');
    expect(created).toHaveLength(4);
    expect(created.flatMap((entry) => entry.delivered)).toEqual([]);
    run.abandon(new Error('refused'));
  });

  it('a Stop while the session is prepared again cancels the turn, sending nothing', async () => {
    const run = await beginChatTurnRun(request);
    const session = await acquire(run);
    await policyRefresh();
    whileCreating = (): void => {
      void cancelChatTurnPreparations(
        IDENTITY,
        (preparation) => preparation.userMessageId === request.turnId,
      );
    };
    await expect(handOver(run, session)).rejects.toThrow('has ended');
    expect(created.flatMap((entry) => entry.delivered)).toEqual([]);
    let status = await parentStatus();
    for (let poll = 0; poll < 200 && status === 'running'; poll += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      status = await parentStatus();
    }
    expect(status).toBe('cancelled');
  });

  it('a Stop, or ten seconds, ends the wait for a change that is still being applied', async () => {
    const end = sessionManager.beginSessionPolicyChange();
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'performance'],
    });
    try {
      const late = await beginChatTurnRun(request);
      const acquired = await acquire(late);
      const timedOut = expect(handOver(late, acquired)).rejects.toThrow(
        'was not sent',
      );
      await jest.advanceTimersByTimeAsync(10_000);
      await timedOut;
      late.abandon(new Error('refused'));

      const stopped = await beginChatTurnRun({ ...request, turnId: 'second' });
      const again = await acquire(stopped);
      const ended = expect(handOver(stopped, again)).rejects.toThrow(
        'has ended',
      );
      await cancelChatTurnPreparations(IDENTITY);
      await ended;
    } finally {
      jest.useRealTimers();
      end();
    }
    expect(created.flatMap((entry) => entry.delivered)).toEqual([]);
  });

  it('a send that keeps a retired session for its background work loses that choice at the next change', async () => {
    const run = await beginChatTurnRun(request);
    const session = await acquire(run);
    await policyRefresh();
    const decidedAt = sessionManager.currentSessionPolicyRevision();
    const keep = (): Promise<AgentSession> =>
      run.execute(() =>
        sessionManager.getOrCreateSession(
          options,
          () => undefined,
          {} as unknown as Parameters<
            typeof sessionManager.getOrCreateSession
          >[2],
          { keepsRetiredSessionAtRevision: decidedAt },
        ),
      );
    expect(await keep()).toBe(session);
    expect(run.awaitsNewSession()).toBe(false);
    await policyRefresh();
    expect(run.awaitsNewSession()).toBe(true);
    expect(await keep()).not.toBe(session);
    run.abandon(new Error('refused'));
  });

  it('an account refresh holds prepared prompts only when its policy content changed, until the sessions are judged', async () => {
    const account = (baseUrl: string): never =>
      ({
        enforcedSettings: [
          {
            organizationId: ORG,
            organizationName: 'Org',
            policies: [
              {
                kind: 'model-gateway',
                baseUrl,
                models: [gatewayModel],
                enforced: false,
                promptCachePassthrough: false,
              },
            ],
          },
        ],
        organizations: [{ id: ORG, name: 'Org' }],
      }) as never;
    await applyEnforcedSettings(account('https://gateway.example'));
    const run = await beginChatTurnRun(request);
    const session = await acquire(run);
    await applyEnforcedSettings(account('https://gateway.example'));
    expect(run.awaitsNewSession()).toBe(false);

    route = 'new';
    const applied = applyEnforcedSettings(account('https://new.example'));
    // From its first tick, before any of it is applied.
    expect(run.awaitsNewSession()).toBe(true);
    await handOver(run, session);
    await applied;
    expect(sessions()).toEqual([
      { route: 'old', delivered: [], closed: true },
      { route: 'new', delivered: ['prompt'], closed: false },
    ]);
    run.settle('completed');
    await applyEnforcedSettings(null);
  });
});

registerDaemonAgentTurnRouteSuite();
