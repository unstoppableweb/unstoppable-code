import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type * as SenderContext from '../../agent-messaging/sender-context';
import { AgentSenderContextError } from '../../agent-messaging/sender-context';
import { TurnAuthPreflightBlockedError } from '../../lib/auth-preflight-error';
import { TurnHeldForBackgroundWorkError } from '../../lib/turn-session-reuse';
import {
  ChatSendAuthorizationRevokedError,
  TerminalDeliveryRefusedError,
} from '../chat-dispatch-authorization';
import { AutoModelRoutingInProgressError } from '../../model-routing/in-progress-error';
import {
  createQueueHarness,
  queuedRequest,
  type QueueHarness,
} from './helpers/queue-harness';

let mockSetupAwait:
  | ((request: ChatSendMessageRequest) => Promise<void>)
  | undefined;
jest.mock('../../agent-messaging/sender-context', () => ({
  ...jest.requireActual<typeof SenderContext>(
    '../../agent-messaging/sender-context',
  ),
  revalidateAgentSenderRequest: (
    request: ChatSendMessageRequest,
  ): Promise<void> => mockSetupAwait?.(request) ?? Promise.resolve(),
  agentSendTargetReadiness: (): Promise<'ready'> => Promise.resolve('ready'),
}));
afterEach(() => {
  mockSetupAwait = undefined;
});

const mockCancelRetainedTerminalAgentInput = jest.fn<
  Promise<string>,
  [unknown, string]
>(() => Promise.resolve('not_found'));
jest.mock('../chat-state-service', () => ({
  getChatStateService: (): Record<string, jest.Mock> => ({
    cancelRetainedTerminalAgentInput: mockCancelRetainedTerminalAgentInput,
    editRetainedTerminalAgentInput: jest.fn(() => Promise.resolve('not_found')),
  }),
}));
afterEach(() => {
  mockCancelRetainedTerminalAgentInput.mockReset();
  mockCancelRetainedTerminalAgentInput.mockImplementation(() =>
    Promise.resolve('not_found'),
  );
});

const target = { projectId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' };

function seed(harness: QueueHarness, count: number): void {
  for (let n = 1; n <= count; n += 1)
    harness.service.hydratePersistedInput(
      queuedRequest(target, `m${n}`),
      `row-${n}`,
      'desktop',
      n,
    );
}

function queuedRowIds(harness: QueueHarness): string[] {
  return harness.service
    .getWorktreeSnapshots('ws-1', 'wt-1')
    .filter((event) => event.chatId === 'chat-1')
    .flatMap((event) => event.queue.map((message) => message.id));
}

describe('chat queue arbitration (CAN-4112)', () => {
  it('delivers an immediate workflow send after a temporary author lookup failure', async () => {
    const harness = createQueueHarness();
    mockSetupAwait = jest
      .fn<Promise<void>, [ChatSendMessageRequest]>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new AgentSenderContextError(
          'owner_context_unavailable',
          'Author lookup unavailable.',
        ),
      )
      .mockResolvedValue(undefined);
    const request: ChatSendMessageRequest = {
      ...queuedRequest(target, 'workflow-input'),
      agentSenderProvenance: {
        version: 1,
        capturedAt: '2026-12-01T00:00:00.000Z',
        acceptedInputId: 'workflow-input',
        sender: {
          kind: 'pipeline',
          executionId: 'execution',
          pipelineId: 'workflow',
          stepId: 'send',
        },
        owner: { kind: 'personal' },
        agentOrigin: { ...target, chatId: 'author' },
      },
    };
    await harness.service.submit(request, 'desktop');
    await harness.flush();
    expect(
      harness.persisted.some((event) => event.queuedMessageIds.length > 0),
    ).toBe(true);
    expect(
      harness.persisted.some((event) => event.mutation?.type === 'cancel'),
    ).toBe(false);
    expect(harness.dispatches).toMatchObject([
      { request: { userMessageId: 'workflow-input' }, fromQueue: true },
    ]);
  });

  it('auto-sends a credit-held message once funding is confirmed, never at zero', async () => {
    let funded = false;
    const harness = createQueueHarness({
      readCreditFunding: () => Promise.resolve(funded),
    });
    harness.service.hydratePersistedInput(
      queuedRequest(target, 'held-credit'),
      'held-credit',
      'portal',
      1,
      undefined,
      undefined,
      { creditRefused: true },
    );
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(harness.dispatches).toHaveLength(0);
    funded = true;
    await Promise.all([
      harness.service.refreshCreditHolds(),
      harness.service.refreshCreditHolds(),
      harness.service.refreshCreditHolds(),
    ]);
    await harness.flush();
    expect(harness.dispatches).toHaveLength(1);
    expect(harness.dispatches[0]?.request.userMessageId).toBe('held-credit');
    await harness.service.refreshCreditHolds();
    await harness.service.refreshCreditHolds();
    await harness.flush();
    expect(harness.dispatches).toHaveLength(1);
  });

  it('CAN-8244 phase 01g3: cancels a row queued in the legacy Pipeline Editor scope unsent, never writing it as dispatching', async () => {
    const legacy = {
      projectId: 'pipeline-editor',
      worktreeId: 'pipeline-editor',
      chatId: 'chat-legacy',
    };
    const harness = createQueueHarness();
    harness.service.hydratePersistedInput(
      queuedRequest(legacy, 'queued-before-cutover'),
      'row-legacy',
      'desktop',
      1,
    );
    harness.service.hydratePersistedInput(
      queuedRequest(legacy, 'queued-second'),
      'row-legacy-2',
      'desktop',
      2,
    );
    // One wake settles every row there.
    harness.service.releaseInputOwnership(legacy);
    await harness.flush();
    expect(harness.dispatches).toHaveLength(0);
    expect(
      harness.persisted.filter((record) => record.mutation?.type === 'cancel'),
    ).toHaveLength(2);
    expect(
      harness.service
        .getWorktreeSnapshots('pipeline-editor', 'pipeline-editor')
        .flatMap((event) => event.queue),
    ).toEqual([]);
    expect(
      harness.persisted.some((record) => record.inFlight !== undefined),
    ).toBe(false);
    expect(
      harness.persisted.find((record) => record.mutation?.type === 'cancel')
        ?.mutation,
    ).toMatchObject({
      type: 'cancel',
      lastErrorMessage: expect.stringContaining('read-only') as unknown,
    });
  });

  it('CAN-8244 phase 01g3: cancels retired legacy rows even with restored auth pause and unfunded credit hold without polling funding', async () => {
    const legacy = {
      projectId: 'pipeline-editor',
      worktreeId: 'pipeline-editor',
      chatId: 'chat-legacy-held',
    };
    const readCreditFunding = jest.fn(() => Promise.resolve(false));
    const harness = createQueueHarness({ readCreditFunding });
    harness.service.hydratePersistedInput(
      queuedRequest(legacy, 'held-before-cutover-1'),
      'row-held-1',
      'desktop',
      1,
      'auth-attempt-1',
      undefined,
      { creditRefused: true },
    );
    harness.service.hydratePersistedInput(
      queuedRequest(legacy, 'held-before-cutover-2'),
      'row-held-2',
      'desktop',
      2,
      'auth-attempt-1',
      undefined,
      { creditRefused: true },
    );
    harness.service.releaseInputOwnership(legacy);
    await harness.flush();
    expect(harness.dispatches).toHaveLength(0);
    expect(readCreditFunding).not.toHaveBeenCalled();
    expect(
      harness.persisted.filter((record) => record.mutation?.type === 'cancel'),
    ).toHaveLength(2);
    expect(
      harness.service
        .getWorktreeSnapshots('pipeline-editor', 'pipeline-editor')
        .flatMap((event) => event.queue),
    ).toEqual([]);
    expect(
      harness.persisted.some((record) => record.inFlight !== undefined),
    ).toBe(false);
  });

  it('only one admitted turn executes per chat', async () => {
    const harness = createQueueHarness();
    seed(harness, 3);
    const held = harness.holdNextDispatch();
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(harness.dispatches).toHaveLength(1);
    expect(harness.dispatches[0]?.request.userMessageId).toBe('m1');

    await expect(harness.service.force(target, 'row-2')).resolves.toBe('busy');
    await harness.flush();
    expect(harness.dispatches).toHaveLength(1);

    held.release();
    await harness.flush();
    expect(harness.dispatches).toHaveLength(1);

    harness.finishTurn(target);
    await harness.flush();
    expect(harness.dispatches).toHaveLength(2);
    expect(harness.dispatches[1]?.request.userMessageId).toBe('m2');
  });

  describe("an agent's retained terminal input on Stop or cancel (CAN-8931)", () => {
    const sender = {
      kind: 'bot' as const,
      botId: 'sender-bot',
      taskId: 'sender-task',
      chatId: 'sender-chat',
    };
    const agentRequest = (userMessageId: string): ChatSendMessageRequest => ({
      ...queuedRequest(target, userMessageId),
      agentSent: { sender, chatTitle: 'Sender', projectLabel: 'Sender' },
      agentSenderProvenance: {
        version: 1,
        capturedAt: '2026-01-01T00:00:00.000Z',
        acceptedInputId: userMessageId,
        sender,
        owner: { kind: 'none' },
      },
    });
    const withdrawnIds = (): string[] =>
      mockCancelRetainedTerminalAgentInput.mock.calls.map((call) => call[1]);
    // One queued row whose dispatch rejects; `stop` cancels its preparation
    // first, as a Stop that lands while it dispatches does.
    const dispatchOnce = async (
      request: ChatSendMessageRequest,
      rejection: Error,
      stop: boolean,
    ): Promise<{ harness: QueueHarness; dispatched: () => number }> => {
      const preparation = { cancelled: false, finish: (): void => undefined };
      let dispatched = 0;
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        dispatch: () => {
          dispatched += 1;
          if (stop) preparation.cancelled = true;
          return Promise.reject(rejection);
        },
      });
      harness.service.hydratePersistedInput(request, 'row-1', 'desktop', 1);
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      return { harness, dispatched: () => dispatched };
    };

    it('withdraws it once when Stop ends the dispatch, and never sends the row again', async () => {
      const { harness, dispatched } = await dispatchOnce(
        agentRequest('agent-1'),
        new AutoModelRoutingInProgressError(),
        true,
      );
      expect(dispatched()).toBe(1);
      expect(queuedRowIds(harness)).toEqual([]);
      expect(withdrawnIds()).toEqual(['agent-1']);
    });

    it('retries a failed withdraw, and the row still settles as stopped', async () => {
      mockCancelRetainedTerminalAgentInput.mockRejectedValueOnce(
        new Error('chat storage unavailable'),
      );
      const { harness, dispatched } = await dispatchOnce(
        agentRequest('agent-1'),
        new AutoModelRoutingInProgressError(),
        true,
      );
      expect(dispatched()).toBe(1);
      expect(queuedRowIds(harness)).toEqual([]);
      expect(withdrawnIds()).toEqual(['agent-1', 'agent-1']);
    });

    it("keeps it without Stop, on a pairing refusal, and for a row that is not an agent's", async () => {
      await dispatchOnce(
        agentRequest('agent-1'),
        new AutoModelRoutingInProgressError(),
        false,
      );
      await dispatchOnce(
        agentRequest('agent-2'),
        new ChatSendAuthorizationRevokedError(),
        false,
      );
      await dispatchOnce(
        queuedRequest(target, 'plain-1'),
        new AutoModelRoutingInProgressError(),
        true,
      );
      expect(withdrawnIds()).toEqual([]);
    });

    it('settles a refused, stopped input once a deletion freeze that cut its saves short rolls back', async () => {
      let paired = true;
      let current = { cancelled: false, finish: (): void => undefined };
      let deletion: { rollback: () => void } | undefined;
      const harness = createQueueHarness({
        beginTurnPreparation: () => {
          current = { cancelled: false, finish: (): void => undefined };
          return current;
        },
        dispatch: (_request, _origin, _fromQueue, authorization) => {
          current.cancelled = true;
          paired = false;
          authorization?.canDispatch?.();
          return Promise.reject(new ChatSendAuthorizationRevokedError());
        },
      });
      // A worktree deletion freezes the queue as the Stop settles, before
      // its saves run.
      mockCancelRetainedTerminalAgentInput.mockImplementationOnce(() => {
        deletion = harness.service.beginWorktreeDeletion(
          target.projectId,
          target.worktreeId,
        );
        return Promise.resolve('not_found');
      });
      harness.service.hydratePersistedInput(
        agentRequest('agent-1'),
        'row-1',
        'desktop',
        1,
      );
      // The controller's pairing check reaches dispatch as the app's does.
      jest
        .spyOn(
          harness.service as unknown as {
            registerDispatchOwner: (...args: unknown[]) => unknown;
          },
          'registerDispatchOwner',
        )
        .mockImplementation((...args: unknown[]) => ({
          userMessageId: args[3],
          canDispatch:
            (args[4] as (() => boolean) | undefined) ?? ((): boolean => true),
        }));
      await expect(
        harness.service.force(
          target,
          'row-1',
          undefined,
          undefined,
          () => paired,
        ),
      ).rejects.toBeInstanceOf(ChatSendAuthorizationRevokedError);
      const settledIds = (): unknown[] =>
        harness.persisted.flatMap((save) =>
          save.mutation?.type === 'settle-agent-input'
            ? [save.mutation.request.userMessageId]
            : [],
        );
      expect(settledIds()).toEqual([]);
      deletion?.rollback();
      await harness.flush();
      expect(settledIds()).toEqual(['agent-1']);
      expect(harness.persisted.at(-1)?.queuedMessageIds).not.toContain('row-1');
    });

    it('withdraws it when its queued row is cancelled', async () => {
      const harness = createQueueHarness();
      // The first row is dispatching, so the rows behind it stay queued.
      harness.service.hydratePersistedInput(
        queuedRequest(target, 'plain-0'),
        'row-1',
        'desktop',
        1,
      );
      harness.service.hydratePersistedInput(
        agentRequest('agent-1'),
        'row-2',
        'desktop',
        2,
      );
      harness.service.hydratePersistedInput(
        queuedRequest(target, 'plain-1'),
        'row-3',
        'desktop',
        3,
      );
      const held = harness.holdNextDispatch();
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      await expect(harness.service.cancel(target, 'row-2')).resolves.toBe(
        'applied',
      );
      await expect(harness.service.cancel(target, 'row-3')).resolves.toBe(
        'applied',
      );
      await harness.flush();
      expect(withdrawnIds()).toEqual(['agent-1']);
      held.release();
      await harness.flush();
    });
  });

  it('force stops the running turn before it sends', async () => {
    const harness = createQueueHarness();
    seed(harness, 2);
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    harness.setProviderTurnActive(target, true);

    await expect(harness.service.force(target, 'row-2')).resolves.toBe(
      'applied',
    );

    expect(harness.events).toEqual([
      'dispatch:m1',
      'cancel:chat-1',
      'dispatch:m2',
    ]);
  });

  it('force and cancel never resend a dispatching message', async () => {
    const harness = createQueueHarness();
    seed(harness, 1);
    const held = harness.holdNextDispatch();
    harness.service.releaseInputOwnership(target);
    await harness.flush();

    await expect(harness.service.cancel(target, 'row-1')).resolves.toBe(
      'not_found',
    );
    await expect(harness.service.force(target, 'row-1')).resolves.toBe(
      'not_found',
    );
    held.release();
    await harness.flush();

    expect(harness.dispatches).toHaveLength(1);
  });

  it('a dispatching message stays durable until its prompt commits', async () => {
    const harness = createQueueHarness();
    seed(harness, 1);
    harness.holdNextDispatch();
    harness.service.releaseInputOwnership(target);
    await harness.flush();

    const last = harness.persisted.at(-1);
    expect(last?.inFlight?.id).toBe('row-1');
    expect(last?.queuedMessageIds).not.toContain('row-1');
  });

  it('an acknowledged send is queued exactly once across a restart', async () => {
    const harness = createQueueHarness();
    const request = queuedRequest(target, 'm1');
    harness.service.hydratePersistedInput(request, 'row-1', 'desktop', 1);
    harness.service.hydratePersistedInput(request, 'row-1', 'desktop', 1);
    harness.service.hydratePersistedInput(
      request,
      'row-1',
      'desktop',
      1,
      undefined,
      undefined,
      { atHead: true },
    );
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    harness.finishTurn(target);
    await harness.flush();

    expect(
      harness.dispatches.filter(
        (dispatch) => dispatch.request.userMessageId === 'm1',
      ),
    ).toHaveLength(1);
    expect(harness.dispatches).toHaveLength(1);
  });

  it('a move commits the whole order before it is published', async () => {
    const harness = createQueueHarness();
    seed(harness, 3);
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(queuedRowIds(harness)).toEqual(['row-2', 'row-3']);

    harness.failNextPersistence(new Error('disk'));
    await expect(
      harness.service.move(target, 'row-3', 'row-2'),
    ).rejects.toThrow('disk');
    expect(queuedRowIds(harness)).toEqual(['row-2', 'row-3']);

    await expect(harness.service.move(target, 'row-3', 'row-2')).resolves.toBe(
      'applied',
    );
    const last = harness.persisted.at(-1);
    expect(last?.mutation?.type).toBe('move');
    expect(last?.queuedMessageIds).toEqual(['row-3', 'row-2']);
    const published = harness.broadcasts.at(-1);
    expect(published?.queue.map((message) => message.id)).toEqual([
      'row-3',
      'row-2',
    ]);
  });

  it('a failed cancel puts the row back in its place', async () => {
    const harness = createQueueHarness();
    seed(harness, 3);
    harness.service.releaseInputOwnership(target);
    await harness.flush();

    harness.failNextPersistence(new Error('disk'));
    await expect(harness.service.cancel(target, 'row-2')).rejects.toThrow(
      'disk',
    );

    expect(queuedRowIds(harness)).toEqual(['row-2', 'row-3']);
  });
});

it('keeps two held automatic inputs durable while later compatible user input proceeds once', async () => {
  let background = true;
  const attempted: string[] = [];
  const delivered: string[] = [];
  const steered = jest.fn((request: { userMessageId: string }) => {
    delivered.push(request.userMessageId);
    return Promise.resolve({ status: 'handled' as const });
  });
  const harness = createQueueHarness({
    hasBackgroundWork: () => background,
    hasNativeBackgroundWork: () => background,
    readPersistedTabOptions: () => Promise.resolve({}),
    decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' }),
    steerQueuedGenerated: steered,
    dispatch: (request) => {
      attempted.push(request.userMessageId);
      if (background && request.userMessageId.startsWith('auto'))
        return Promise.reject(new TurnHeldForBackgroundWorkError());
      delivered.push(request.userMessageId);
      return Promise.resolve();
    },
  });
  for (const id of ['auto1', 'auto2']) {
    harness.service.hydratePersistedInput(
      {
        ...queuedRequest(target, id),
        initiationSource: 'automation',
        automationName: 'Test automation',
      },
      `row-${id}`,
      'desktop',
      1,
    );
  }
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(attempted).toEqual(['auto1', 'auto2']);
  await harness.service.submit(queuedRequest(target, 'user1'), 'desktop');
  await harness.flush();
  expect(attempted).toEqual(['auto1', 'auto2', 'user1']);
  expect(harness.cancels).toEqual([]);
  expect(delivered).toEqual(['user1']);
  const rows = harness.service.getWorktreeSnapshots('ws-1', 'wt-1')[0]?.queue;
  expect(rows?.map((row) => [row.id, row.waitingReason])).toEqual([
    ['row-auto1', 'background_work'],
    ['row-auto2', 'background_work'],
  ]);
  // A later foreground turn must not turn a held automatic input into a
  // steer that bypasses the session-identity refusal which parked it.
  harness.setProviderTurnActive(target, true);
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(steered).not.toHaveBeenCalled();
  harness.setProviderTurnActive(target, false);
  harness.finishTurn(target);
  await harness.flush();
  expect(attempted).toEqual(['auto1', 'auto2', 'user1']);
  background = false;
  harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
  await harness.flush();
  expect(attempted).toEqual(['auto1', 'auto2', 'user1', 'auto1']);
  // Once native work ends, the second automatic input may legitimately steer
  // into the first input's reply. Both deliver once, in their original order.
  expect(delivered).toEqual(['user1', 'auto1', 'auto2']);
  expect(steered).toHaveBeenCalledTimes(1);
  expect(steered.mock.calls[0]?.[0].userMessageId).toBe('auto2');
  harness.finishTurn(target);
  await harness.flush();
  expect(delivered).toEqual(['user1', 'auto1', 'auto2']);
  expect(attempted).toEqual(['auto1', 'auto2', 'user1', 'auto1']);
  expect(harness.service.getWorktreeSnapshots('ws-1', 'wt-1')).toEqual([]);
});

it("retires another computer's queued plan implementation the terminal refuses, and later prompts still run (CAN-8775)", async () => {
  const refusal = 'This chat runs in a terminal on that computer.';
  const attempted: string[] = [];
  const harness = createQueueHarness({
    dispatch: (request) => {
      attempted.push(request.userMessageId);
      return request.userMessageId === 'remote-implement'
        ? Promise.reject(new TerminalDeliveryRefusedError())
        : Promise.resolve();
    },
  });
  harness.setProviderTurnActive(target, true);
  await harness.service.submit(
    queuedRequest(target, 'remote-implement', 'Implement the plan'),
    'desktop',
    undefined,
    { canCommit: () => true },
  );
  await harness.service.submit(queuedRequest(target, 'later'), 'desktop');
  harness.setProviderTurnActive(target, false);
  harness.finishTurn(target);
  await harness.flush();
  // Refused once and retired, keeping its prompt as a failed turn with the
  // reason, not parked.
  expect(attempted).toEqual(['remote-implement', 'later']);
  expect(queuedRowIds(harness)).toEqual([]);
  expect(
    harness.persisted.find(
      (write) =>
        write.mutation?.type === 'cancel' &&
        write.mutation.request.userMessageId === 'remote-implement',
    )?.mutation,
  ).toMatchObject({
    lastErrorMessage: refusal,
    keepPromptAsFailed: true,
    request: { text: 'Implement the plan' },
  });
});

it('retires a refused implementation without its prompt once its sender unpairs before the save (CAN-8775)', async () => {
  let paired = true;
  const cancels: Array<{ userMessageId: string; kept: boolean }> = [];
  const attempted: string[] = [];
  const harness = createQueueHarness({
    dispatch: (request) => {
      attempted.push(request.userMessageId);
      if (request.userMessageId !== 'remote-implement')
        return Promise.resolve();
      // The sender unpairs while the refusal settles.
      paired = false;
      return Promise.reject(new TerminalDeliveryRefusedError());
    },
    persistRuntime: (_target, _ids, _active, mutation, ...rest) => {
      // The real commit runs the write's pairing check before it publishes.
      rest[3]?.beforePublish?.();
      if (mutation?.type === 'cancel')
        cancels.push({
          userMessageId: mutation.request.userMessageId,
          kept: mutation.keepPromptAsFailed === true,
        });
    },
  });
  harness.setProviderTurnActive(target, true);
  await harness.service.submit(
    queuedRequest(target, 'remote-implement', 'Implement the plan'),
    'desktop',
    undefined,
    { canCommit: () => paired },
  );
  await harness.service.submit(queuedRequest(target, 'later'), 'desktop');
  harness.setProviderTurnActive(target, false);
  harness.finishTurn(target);
  await harness.flush();
  // Retired once, without writing the unpaired sender's prompt, and the
  // queue moves on.
  expect(cancels).toEqual([{ userMessageId: 'remote-implement', kept: false }]);
  expect(attempted).toEqual(['remote-implement', 'later']);
  expect(queuedRowIds(harness)).toEqual([]);
});

it('keeps a refused implementation durable while its keep save retries, through a queue save in between (CAN-8775)', async () => {
  const saves: Array<{ keep: boolean; carried: boolean }> = [];
  let refusedAt = -1;
  let failKeep = true;
  const harness: QueueHarness = createQueueHarness({
    dispatch: (request) => {
      if (request.userMessageId !== 'remote-implement')
        return Promise.resolve();
      refusedAt = saves.length;
      return Promise.reject(new TerminalDeliveryRefusedError());
    },
    persistRuntime: (
      _target,
      _ids,
      _active,
      mutation,
      rows,
      _user,
      inFlight,
    ) => {
      const keep =
        mutation?.type === 'cancel' && mutation.keepPromptAsFailed === true;
      if (keep && failKeep) {
        failKeep = false;
        // Another prompt is queued while the keep save retries.
        void harness.service.submit(queuedRequest(target, 'later'), 'desktop');
        return Promise.reject(new Error('disk busy'));
      }
      saves.push({
        keep,
        carried:
          inFlight?.request.userMessageId === 'remote-implement' ||
          (rows ?? []).some(
            (row) => row.request.userMessageId === 'remote-implement',
          ),
      });
      return Promise.resolve();
    },
  });
  harness.setProviderTurnActive(target, true);
  await harness.service.submit(
    queuedRequest(target, 'remote-implement', 'Implement the plan'),
    'desktop',
    undefined,
    { canCommit: () => true },
  );
  harness.setProviderTurnActive(target, false);
  harness.finishTurn(target);
  await harness.flush();
  const keptAt = saves.findIndex((save) => save.keep);
  // Every save before the keep commits still carries the refused row, so a
  // restart in that window finds it; the keep's own save retires it.
  expect(keptAt).toBeGreaterThan(refusedAt);
  const between = saves.slice(refusedAt, keptAt);
  expect(between.length).toBeGreaterThan(0);
  expect(between.every((save) => save.carried)).toBe(true);
  expect(saves.slice(keptAt + 1).some((save) => save.carried)).toBe(false);
});

it("keeps a refused implementation's prompt whenever a deletion rolls back while its keep can't save (CAN-8775)", async () => {
  // The rollback can land at any point after the freeze; each delay is a
  // fresh chat, and the prompt must survive every one.
  for (let ticks = 0; ticks < 12; ticks += 1) {
    let refusals = 0;
    const kept: string[] = [];
    const harness: QueueHarness = createQueueHarness({
      dispatch: (request) => {
        if (request.userMessageId !== 'remote-implement')
          return Promise.resolve();
        refusals += 1;
        if (refusals === 1) {
          const deletion = harness.service.beginWorktreeDeletion(
            'ws-1',
            'wt-1',
          );
          void (async (): Promise<void> => {
            for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
            deletion.rollback();
          })();
        }
        return Promise.reject(new TerminalDeliveryRefusedError());
      },
      persistRuntime: (_target, _ids, _active, mutation) => {
        if (mutation?.type === 'cancel' && mutation.keepPromptAsFailed === true)
          kept.push(mutation.request.userMessageId);
      },
    });
    harness.setProviderTurnActive(target, true);
    await harness.service.submit(
      queuedRequest(target, 'remote-implement', 'Implement the plan'),
      'desktop',
      undefined,
      { canCommit: () => true },
    );
    harness.setProviderTurnActive(target, false);
    harness.finishTurn(target);
    await harness.flush();
    expect({ ticks, kept }).toEqual({ ticks, kept: ['remote-implement'] });
  }
});

it("never saves a revoked sender's refused row again after its cancel (CAN-8775)", async () => {
  let paired = true;
  let cancelled = false;
  const carriedAfterCancel: boolean[] = [];
  const harness: QueueHarness = createQueueHarness({
    dispatch: (request) => {
      if (request.userMessageId !== 'remote-implement')
        return Promise.resolve();
      // The sender unpairs while the refusal settles.
      paired = false;
      return Promise.reject(new TerminalDeliveryRefusedError());
    },
    persistRuntime: (
      _target,
      _ids,
      _active,
      mutation,
      rows,
      _user,
      inFlight,
      write,
    ) => {
      // The real commit runs the write's pairing check before it publishes.
      write?.beforePublish?.();
      const carried =
        inFlight?.request.userMessageId === 'remote-implement' ||
        (rows ?? []).some(
          (row) => row.request.userMessageId === 'remote-implement',
        );
      if (cancelled) carriedAfterCancel.push(carried);
      if (
        mutation?.type === 'cancel' &&
        mutation.request.userMessageId === 'remote-implement'
      ) {
        cancelled = true;
        // Another prompt is queued as the plain cancel commits.
        void harness.service.submit(queuedRequest(target, 'later'), 'desktop');
      }
    },
  });
  harness.setProviderTurnActive(target, true);
  await harness.service.submit(
    queuedRequest(target, 'remote-implement', 'Implement the plan'),
    'desktop',
    undefined,
    { canCommit: () => paired },
  );
  harness.setProviderTurnActive(target, false);
  harness.finishTurn(target);
  await harness.flush();
  // No save after the cancel brings the cancelled row back.
  expect(cancelled).toBe(true);
  expect(carriedAfterCancel.length).toBeGreaterThan(0);
  expect(carriedAfterCancel.every((carried) => !carried)).toBe(true);
});

it("keeps a refused implementation's prompt through a chat deletion that rolls back (CAN-8775)", async () => {
  let deletion: { rollback(): void } | undefined;
  let refusals = 0;
  const kept: string[] = [];
  const harness = createQueueHarness({
    dispatch: (request) => {
      if (request.userMessageId !== 'remote-implement')
        return Promise.resolve();
      refusals += 1;
      // A chat deletion freezes the queue while the refusal settles.
      deletion ??= harness.service.beginWorktreeDeletion('ws-1', 'wt-1');
      return Promise.reject(new TerminalDeliveryRefusedError());
    },
    persistRuntime: (_target, _ids, _active, mutation) => {
      if (mutation?.type === 'cancel' && mutation.keepPromptAsFailed === true)
        kept.push(mutation.request.userMessageId);
    },
  });
  harness.setProviderTurnActive(target, true);
  await harness.service.submit(
    queuedRequest(target, 'remote-implement', 'Implement the plan'),
    'desktop',
    undefined,
    { canCommit: () => true },
  );
  harness.setProviderTurnActive(target, false);
  harness.finishTurn(target);
  await harness.flush();
  // Frozen: nothing saved yet, and the row isn't dropped.
  expect(kept).toEqual([]);
  expect(queuedRowIds(harness)).toHaveLength(1);
  deletion?.rollback();
  await harness.flush();
  // After the rollback it is refused again and kept as a failed turn.
  expect(refusals).toBe(2);
  expect(kept).toEqual(['remote-implement']);
  expect(queuedRowIds(harness)).toEqual([]);
});

it('releases an earlier background-held row despite a later row external refusal', async () => {
  let background = true;
  const attempts: string[] = [];
  const harness = createQueueHarness({
    hasBackgroundWork: () => background,
    hasNativeBackgroundWork: () => background,
    readPersistedTabOptions: () => Promise.resolve({}),
    decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' }),
    dispatch: (request) => {
      attempts.push(request.userMessageId);
      if (request.userMessageId === 'later')
        return Promise.reject(new TurnAuthPreflightBlockedError([]));
      if (background)
        return Promise.reject(new TurnHeldForBackgroundWorkError());
      return Promise.resolve();
    },
  });
  for (const id of ['earlier', 'later'])
    harness.service.hydratePersistedInput(
      queuedRequest(target, id),
      id,
      'desktop',
      1,
    );
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'later']);
  background = false;
  harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'later', 'earlier']);
  expect(queuedRowIds(harness)).toEqual(['later']);
  harness.service.onTurnTerminal(target, 'complete', 'earlier');
  await harness.flush();
  harness.service.reconcileSessionActivity();
  await harness.service.setEditLock(target, 'later', true);
  await harness.service.setEditLock(target, 'later', false);
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'later', 'earlier']);
  expect(queuedRowIds(harness)).toEqual(['later']);
});

it.each(['unlock', 'save'])(
  'wakes the first eligible edited row past a background hold: %s',
  async (action) => {
    const attempts: string[] = [];
    const harness = createQueueHarness({
      hasBackgroundWork: () => true,
      hasNativeBackgroundWork: () => true,
      readPersistedTabOptions: () => Promise.resolve({}),
      decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' }),
      dispatch: (request) => {
        attempts.push(request.userMessageId);
        return request.userMessageId === 'held'
          ? Promise.reject(new TurnHeldForBackgroundWorkError())
          : Promise.resolve();
      },
    });
    harness.service.hydratePersistedInput(
      queuedRequest(target, 'held'),
      'held',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    harness.service.hydratePersistedInput(
      queuedRequest(target, 'edited'),
      'edited',
      'desktop',
      2,
    );
    await harness.service.setEditLock(target, 'edited', true);
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(attempts).toEqual(['held']);
    if (action === 'unlock')
      await harness.service.setEditLock(target, 'edited', false);
    else if (action === 'save')
      await harness.service.edit({
        ...target,
        entryId: 'edited',
        text: 'saved',
      });
    await harness.flush();
    expect(attempts).toEqual(['held', 'edited']);
    expect(queuedRowIds(harness)).toEqual(['held']);
  },
);

it('wakes an earlier released row when native work ends during a later auth refusal', async () => {
  let background = true;
  let refuse = (): void => undefined;
  const pendingRefusal = new Promise<void>((_resolve, reject) => {
    refuse = (): void => reject(new TurnAuthPreflightBlockedError([]));
  });
  const attempts: string[] = [];
  const harness = createQueueHarness({
    hasBackgroundWork: () => background,
    hasNativeBackgroundWork: () => background,
    readPersistedTabOptions: () => Promise.resolve({}),
    decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' }),
    dispatch: (request) => {
      attempts.push(request.userMessageId);
      if (request.userMessageId === 'later') return pendingRefusal;
      return background
        ? Promise.reject(new TurnHeldForBackgroundWorkError())
        : Promise.resolve();
    },
  });
  for (const id of ['earlier', 'later'])
    harness.service.hydratePersistedInput(
      queuedRequest(target, id),
      id,
      'desktop',
      1,
    );
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'later']);
  background = false;
  harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
  refuse();
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'later', 'earlier']);
  harness.service.onTurnTerminal(target, 'complete', 'earlier');
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'later', 'earlier']);
  expect(queuedRowIds(harness)).toEqual(['later']);
});

it.each(['provider events', 'agent setup'])(
  'honors an external refusal established while awaiting %s',
  async (boundary) => {
    const attempts: string[] = [];
    let forced = false;
    const refuseDuringWait = async (): Promise<void> => {
      if (forced) return;
      forced = true;
      await expect(
        harness.service.force(target, 'parked'),
      ).rejects.toBeInstanceOf(TurnAuthPreflightBlockedError);
    };
    const harness: QueueHarness = createQueueHarness({
      drainProviderEvents:
        boundary === 'provider events'
          ? refuseDuringWait
          : () => Promise.resolve(),
      dispatch: (request) => {
        attempts.push(request.userMessageId);
        return Promise.reject(new TurnAuthPreflightBlockedError([]));
      },
    });
    if (boundary === 'agent setup') mockSetupAwait = refuseDuringWait;
    harness.service.hydratePersistedInput(
      {
        ...queuedRequest(target, 'parked'),
        ...(boundary === 'agent setup'
          ? { agentSendSetup: { version: 1 as const } }
          : {}),
      },
      'parked',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(attempts).toEqual(['parked']);
    expect(queuedRowIds(harness)).toEqual(['parked']);
  },
);

it('reselects an earlier released row after awaiting agent setup', async () => {
  let background = true;
  const attempts: string[] = [];
  const harness = createQueueHarness({
    hasBackgroundWork: () => background,
    hasNativeBackgroundWork: () => background,
    readPersistedTabOptions: () => Promise.resolve({}),
    decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' }),
    dispatch: (request) => {
      attempts.push(request.userMessageId);
      return background
        ? Promise.reject(new TurnHeldForBackgroundWorkError())
        : Promise.resolve();
    },
  });
  harness.service.hydratePersistedInput(
    queuedRequest(target, 'earlier'),
    'earlier',
    'desktop',
    1,
  );
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  mockSetupAwait = (): Promise<void> => {
    background = false;
    return Promise.resolve();
  };
  harness.service.hydratePersistedInput(
    { ...queuedRequest(target, 'setup'), agentSendSetup: { version: 1 } },
    'setup',
    'desktop',
    2,
  );
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'earlier']);
  expect(queuedRowIds(harness)).toEqual(['setup']);
  harness.service.onTurnTerminal(target, 'complete', 'earlier');
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'earlier', 'setup']);
});

it('wakes the eligible row when acquiring its edit lock rolls back', async () => {
  const attempts: string[] = [];
  let rejectSave = (): void => undefined;
  const pendingSave = new Promise<void>((_resolve, reject) => {
    rejectSave = (): void => reject(new Error('lock save failed'));
  });
  let holdSave = false;
  const harness = createQueueHarness({
    hasBackgroundWork: () => true,
    hasNativeBackgroundWork: () => true,
    readPersistedTabOptions: () => Promise.resolve({}),
    decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' }),
    persistRuntime: () => (holdSave ? pendingSave : Promise.resolve()),
    dispatch: (request) => {
      attempts.push(request.userMessageId);
      return request.userMessageId === 'held'
        ? Promise.reject(new TurnHeldForBackgroundWorkError())
        : Promise.resolve();
    },
  });
  harness.service.hydratePersistedInput(
    queuedRequest(target, 'held'),
    'held',
    'desktop',
    1,
  );
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  harness.service.hydratePersistedInput(
    queuedRequest(target, 'edited'),
    'edited',
    'desktop',
    2,
  );
  holdSave = true;
  const acquisition = harness.service.setEditLock(target, 'edited', true);
  const failedAcquisition =
    expect(acquisition).rejects.toThrow('lock save failed');
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(attempts).toEqual(['held']);
  holdSave = false;
  rejectSave();
  await failedAcquisition;
  await harness.flush();
  expect(attempts).toEqual(['held', 'edited']);
  expect(queuedRowIds(harness)).toEqual(['held']);
});

it('does not steer an externally refused automatic update into an earlier released turn', async () => {
  let background = true;
  const attempts: string[] = [];
  const steered = jest.fn(() =>
    Promise.resolve({ status: 'handled' as const }),
  );
  const harness = createQueueHarness({
    hasBackgroundWork: () => background,
    hasNativeBackgroundWork: () => background,
    readPersistedTabOptions: () => Promise.resolve({}),
    decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' }),
    steerQueuedGenerated: steered,
    dispatch: (request) => {
      attempts.push(request.userMessageId);
      if (request.userMessageId === 'automatic')
        return Promise.reject(new TurnAuthPreflightBlockedError([]));
      return background
        ? Promise.reject(new TurnHeldForBackgroundWorkError())
        : Promise.resolve();
    },
  });
  harness.service.hydratePersistedInput(
    queuedRequest(target, 'earlier'),
    'earlier',
    'desktop',
    1,
  );
  harness.service.hydratePersistedInput(
    {
      ...queuedRequest(target, 'automatic'),
      initiationSource: 'automation',
      automationName: 'Test update',
    },
    'automatic',
    'desktop',
    2,
  );
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'automatic']);
  background = false;
  harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
  await harness.flush();
  expect(attempts).toEqual(['earlier', 'automatic', 'earlier']);
  harness.setProviderTurnActive(target, true);
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(steered).not.toHaveBeenCalled();
  expect(queuedRowIds(harness)).toEqual(['automatic']);
});

it('restores a refused row ahead of its successor after an earlier held row is cancelled', async () => {
  const attempts: string[] = [];
  let refuseMiddle = (): void => undefined;
  const middleRefusal = new Promise<void>((_resolve, reject) => {
    refuseMiddle = (): void => reject(new TurnAuthPreflightBlockedError([]));
  });
  const harness = createQueueHarness({
    hasBackgroundWork: () => true,
    hasNativeBackgroundWork: () => true,
    readPersistedTabOptions: () => Promise.resolve({}),
    decideTurnSessionReuse: () => Promise.resolve({ kind: 'reuse' }),
    dispatch: (request) => {
      attempts.push(request.userMessageId);
      if (request.userMessageId === 'held')
        return Promise.reject(new TurnHeldForBackgroundWorkError());
      if (request.userMessageId === 'middle') return middleRefusal;
      return Promise.resolve();
    },
  });
  for (const id of ['held', 'middle', 'last'])
    harness.service.hydratePersistedInput(
      queuedRequest(target, id),
      id,
      'desktop',
      1,
    );
  harness.service.releaseInputOwnership(target);
  await harness.flush();
  expect(attempts).toEqual(['held', 'middle']);
  await harness.service.cancel(target, 'held');
  await harness.flush();
  refuseMiddle();
  await harness.flush();
  expect(queuedRowIds(harness)).toEqual(['middle', 'last']);
  expect(attempts).toEqual(['held', 'middle']);
});
