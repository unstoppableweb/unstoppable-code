import type * as InMemoryApprovalDaemonModule from '../../__tests__/helpers/in-memory-approval-daemon';
import type * as ModelGatewayCustodyCallersModule from '../../canopy-runtime/model-gateway-custody-callers';
import { spawn, type ChildProcess } from 'node:child_process';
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
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import { installApprovalTurnPauses } from '../approval-turn-pauses';
import {
  hasPendingApprovalForSession,
  rejectAllApprovalsForSession,
  resetPendingApprovalsForTests,
  resolveApproval,
} from '../pending-approvals';
import {
  endHostedClaudeProcesses,
  registerHostedClaudeProcess,
  unregisterHostedClaudeProcess,
} from '@canopy/execution-engine/node/agent-host/process/claude-process-registry';
import * as claudeSession from '@canopy/desktop-shared/node/agent/providers/claude/claude-session';
import * as sessionManager from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  buildSessionKey,
  registerSession,
  unregisterSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  agentSessionRuntime,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import { approvalModeHandle } from '../../agent-runs/turn-control-worker';
import {
  captureClaudeStopFence as captureStopFence,
  interruptClaudeSessionForStop as interruptForStop,
  isClaudeStopFenceCurrent as isStopFenceCurrent,
} from '../../agent-runs/turn-stop-fence';
import { sharedApprovalDaemon } from '../../__tests__/helpers/in-memory-approval-daemon';
import { registerMainAgentTurnOperationsSuite } from '../../canopy-runtime/__tests__/main-agent-turn-operations-suite';
import {
  ApprovalRequestEndedError,
  requestApprovalDecision,
} from '../prompt-bridge';

jest.mock(
  '../../canopy-runtime/daemon-approval-pending-route',
  (): unknown =>
    jest
      .requireActual<typeof InMemoryApprovalDaemonModule>(
        '../../__tests__/helpers/in-memory-approval-daemon',
      )
      .sharedApprovalDaemon().route,
);
jest.mock(
  '../../canopy-runtime/model-gateway-custody-callers',
  (): typeof ModelGatewayCustodyCallersModule => ({
    ...jest.requireActual<typeof ModelGatewayCustodyCallersModule>(
      '../../canopy-runtime/model-gateway-custody-callers',
    ),
    readModelGatewayDeviceSnapshot: () =>
      Promise.resolve({
        organizationId: '00000000-0000-4000-8000-000000000001',
        gateway: null,
        gatewayKind: null,
        revision: 'absent',
        endpointHosts: [],
      }),
  }),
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

const IDENTITY = { projectId: 'ws', worktreeId: 'wt', chatId: 'chat' };
const SESSION = 'session';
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
  installApprovalTurnPauses(commitTurnPause);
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

it('a denied, cancelled or expired approval settles as that', async () => {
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
});

it("a waiting card pauses its chat's turn until it is answered", async () => {
  commitTurnPause.mockRejectedValueOnce(new Error('no tab'));
  const unrecorded = approve();
  await until(() => cards().length === 1);
  const [unrecordedCard] = cards();
  if (!unrecordedCard) throw new Error('no card');
  await answer(unrecordedCard, ALLOW);
  await expect(unrecorded).resolves.toMatchObject({ decision: ALLOW });
  await until(() => commitTurnPause.mock.calls.length === 2);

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

it('an approval needs no turn of the app', async () => {
  const decision = approve();
  await until(() => cards().length === 1);
  const [card] = cards();
  if (!card) throw new Error('no card');
  expect(hasPendingApprovalForSession(SESSION)).toBe(true);
  await expect(answer(card, ALLOW)).resolves.toBe(true);
  await expect(decision).resolves.toMatchObject({ decision: ALLOW });
});

describe('approval mode and Stop of an open session (CAN-9115)', () => {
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

  it('a guarded approval-mode change is refused once its guard fails (CAN-9909)', async () => {
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    await expect(
      handle.setApprovalMode('full-access', () => false),
    ).rejects.toThrow('Remote pairing ended');
    expect(setApprovalMode).not.toHaveBeenCalled();
  });

  it('an approval-mode change applies to the open session', async () => {
    const handle = approvalModeHandle('ws', 'wt', 'chat');
    if (!handle) throw new Error('no handle');
    await handle.setApprovalMode('ask');
    expect(setApprovalMode).toHaveBeenCalledWith('ask');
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
});

function startHosted(
  sessionInstanceId: string,
  startedAtMs = Date.now(),
): { child: ChildProcess; pid: number } {
  const child = spawn(
    process.execPath,
    ['-e', 'setInterval(() => undefined, 1000)'],
    { detached: true, stdio: 'ignore' },
  );
  const { pid } = child;
  if (pid === undefined) throw new Error('Expected a process');
  registerHostedClaudeProcess({
    pid,
    startedAtMs,
    executable: process.execPath,
    sessionKey: 'chat',
    sessionInstanceId,
  });
  child.once('exit', () => unregisterHostedClaudeProcess(pid));
  return { child, pid };
}

describe('a chat session that does not finish closing (CAN-9911)', () => {
  it('leaves alone a process that has the PID of a CLI that ended, and waits for that exit to be reported', async () => {
    const { child, pid } = startHosted('reused', Date.now() - 60_000);
    try {
      let ended = false;
      const closing = endHostedClaudeProcesses('reused').then(() => {
        ended = true;
      });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1_500);
      });
      expect(child.exitCode ?? child.signalCode).toBeNull();
      expect(ended).toBe(false);
      unregisterHostedClaudeProcess(pid);
      await closing;
      expect(child.exitCode ?? child.signalCode).toBeNull();
    } finally {
      unregisterHostedClaudeProcess(pid);
      child.kill('SIGKILL');
    }
  });

  it('is listed as closing until it is ended by force, which ends the processes of that session only', async () => {
    const chat = { worktreeId: 'wt', chatId: 'closing' };
    const key = buildSessionKey('ws', chat.worktreeId, chat.chatId);
    const listed = (): object[] =>
      sessionManager.getUnsettledChatSessions('ws');
    const release = sessionManager.beginSessionTurnPreparation(key);
    expect(listed()).toEqual([{ ...chat, starting: true }]);
    release();
    expect(listed()).toEqual([]);

    const fake: Partial<AgentSession> = {
      isDisposed: () => false,
      destroy: () => new Promise<void>(() => undefined),
    };
    const session = fake as AgentSession;
    const { child: own } = startHosted(
      sessionManager.getSessionInstanceId(session),
    );
    const { child: successor } = startHosted('another-session');
    const forceEnd = (): Promise<boolean> =>
      sessionManager.forceEndSessionTeardowns(
        'ws',
        chat.worktreeId,
        chat.chatId,
        endHostedClaudeProcesses,
        200,
      );
    try {
      const controller = new AbortController();
      registerSession(key, session, controller, 'claude');
      expect(await forceEnd()).toBe(false);
      expect(own.exitCode ?? own.signalCode).toBeNull();

      void sessionManager.destroySession('ws', chat.worktreeId, chat.chatId);
      await until(() => listed().length > 0);
      expect(listed()).toEqual([{ ...chat, starting: false }]);

      expect(await forceEnd()).toBe(true);
      expect(own.exitCode ?? own.signalCode).toBe('SIGKILL');
      expect(successor.exitCode ?? successor.signalCode).toBeNull();
      expect(controller.signal.aborted).toBe(true);
      expect(listed()).toEqual([]);
    } finally {
      own.kill('SIGKILL');
      successor.kill('SIGKILL');
      unregisterSession(key);
    }
  });
});

registerMainAgentTurnOperationsSuite();
