import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type * as SenderContext from '../../agent-messaging/sender-context';
import { AgentSenderContextError } from '../../agent-messaging/sender-context';
import { TurnAuthPreflightBlockedError } from '../../lib/auth-preflight-error';
import { TurnHeldForBackgroundWorkError } from '../../lib/turn-session-reuse';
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

jest.mock('../chat-state-service', () => ({
  getChatStateService: (): Record<string, jest.Mock> => ({
    cancelRetainedTerminalAgentInput: jest.fn(() =>
      Promise.resolve('not_found'),
    ),
    editRetainedTerminalAgentInput: jest.fn(() => Promise.resolve('not_found')),
  }),
}));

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
