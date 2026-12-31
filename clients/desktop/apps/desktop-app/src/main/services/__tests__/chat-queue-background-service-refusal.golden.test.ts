import {
  RemoteOperationService,
  type OperationLedgerTransport,
  type OwnerLiveness,
} from '@canopy/core-runtime/node/operations';
import { returnedPlace } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  BackgroundServiceRefusedBeforeSaveError,
  isBackgroundServiceNotRunning,
} from '../../agent-runs/background-service-refusal';
import { TurnWorkerUnavailableError } from '../../agent-runs/turn-runs';
import { TaskChatSettingsUnservedError } from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import { ChatSendAuthorizationRevokedError } from '../chat-dispatch-authorization';
import { TurnAuthPreflightBlockedError } from '../../lib/auth-preflight-error';
import { AutoModelRoutingInProgressError } from '../../model-routing/in-progress-error';
import type { ChatQueueEditRequest } from '@canopy/desktop-shared/types';
import {
  createQueueHarness,
  queuedRequest,
  type QueueHarness,
} from './helpers/queue-harness';
import type * as SenderContext from '../../agent-messaging/sender-context';
import {
  MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
  MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR,
  ModelHarnessAssignmentsRefusedBeforeSaveError,
} from '../../models/fresh-pin-harness';
import {
  markModelHarnessAssignmentsRead,
  markModelHarnessAssignmentsUnread,
  resetModelHarnessReadStateForTests,
} from '../../models/model-harness-read-state';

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
jest.mock('../../agent-messaging/sender-context', () => ({
  ...jest.requireActual<typeof SenderContext>(
    '../../agent-messaging/sender-context',
  ),
  revalidateAgentSenderRequest: (): Promise<void> => Promise.resolve(),
  agentSendTargetReadiness: (): Promise<'ready'> => Promise.resolve('ready'),
}));
afterEach(() => {
  mockCancelRetainedTerminalAgentInput.mockReset();
  mockCancelRetainedTerminalAgentInput.mockImplementation(() =>
    Promise.resolve('not_found'),
  );
});

const target = { projectId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' };

async function lateAdmission(): Promise<TurnWorkerUnavailableError> {
  const remote = new RemoteOperationService({
    transport: (): Promise<OperationLedgerTransport> =>
      new Promise<OperationLedgerTransport>(() => undefined),
    admitWithinMs: 1,
    liveness: {
      read: (): Promise<OwnerLiveness> => Promise.resolve('not-running'),
    },
  });
  try {
    const late = await remote
      .admit({
        kind: 'core.chat.turn.run',
        status: 'running',
        origin: { kind: 'client', sourceId: 'desktop-window-1' },
        owner: { kind: 'system', id: 'local-desktop' },
        scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' },
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    return new TurnWorkerUnavailableError({ cause: late });
  } finally {
    remote.close();
  }
}

interface ServiceOutage {
  harness: QueueHarness;
  attempts: string[];
  delivered: string[];
  restore(): void;
}

async function serviceDown(
  refused: 'after save' | 'before save' = 'after save',
): Promise<ServiceOutage> {
  const late = await lateAdmission();
  const refusal =
    refused === 'before save'
      ? new BackgroundServiceRefusedBeforeSaveError(late.cause)
      : late;
  const attempts: string[] = [];
  const delivered: string[] = [];
  let down = true;
  const harness = createQueueHarness({
    dispatch: (request) => {
      attempts.push(request.userMessageId);
      if (down) return Promise.reject(refusal);
      delivered.push(request.userMessageId);
      return Promise.resolve();
    },
  });
  return {
    harness,
    attempts,
    delivered,
    restore: (): void => {
      down = false;
    },
  };
}

function queuedRowIds(harness: QueueHarness): string[] {
  return harness.service
    .getWorktreeSnapshots('ws-1', 'wt-1')
    .filter((event) => event.chatId === 'chat-1')
    .flatMap((event) => event.queue.map((message) => message.id));
}

describe('a send refused while the background service is down (CAN-6986)', () => {
  it.each([
    ['a new message id', 'm2'],
    ['the same message id', 'm1'],
  ])(
    "delivers Home's retry once, with %s, and keeps no row",
    async (_label, retryId) => {
      const outage = await serviceDown();
      const { harness } = outage;

      const refused = await harness.service
        .submit(queuedRequest(target, 'm1'), 'desktop')
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(isBackgroundServiceNotRunning(refused)).toBe(true);
      await harness.flush();
      expect(queuedRowIds(harness)).toEqual([]);

      outage.restore();
      await harness.service.submit(queuedRequest(target, retryId), 'desktop');
      await harness.flush();
      harness.finishTurn(target);
      await harness.flush();

      expect(outage.attempts).toEqual(['m1', retryId]);
      expect(outage.delivered).toEqual([retryId]);
      expect(queuedRowIds(harness)).toEqual([]);
    },
  );

  it.each(['after save', 'before save'] as const)(
    'keeps a row refused %s while draining, and delivers each message once',
    async (refused) => {
      const outage = await serviceDown(refused);
      const { harness } = outage;
      harness.service.hydratePersistedInput(
        queuedRequest(target, 'queued'),
        'queued',
        'desktop',
        1,
      );
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      expect(outage.attempts).toEqual(['queued']);
      expect(queuedRowIds(harness)).toEqual(['queued']);

      outage.restore();
      await harness.service.submit(queuedRequest(target, 'next'), 'desktop');
      await harness.flush();
      harness.finishTurn(target);
      await harness.flush();
      harness.finishTurn(target);
      await harness.flush();

      expect(outage.delivered).toEqual(['queued', 'next']);
      expect(queuedRowIds(harness)).toEqual([]);
    },
  );

  it.each([
    ['before the service is back', 'the same message id', true, 'r1'],
    ['before the service is back', 'a new message id', true, 'r2'],
    ['after the service is back', 'the same message id', false, 'r1'],
    ['after the service is back', 'a new message id', false, 'r2'],
  ])(
    "delivers a controller's re-send %s once, with %s, and keeps no row",
    async (_when, _id, resendWhileDown, resendId) => {
      const outage = await serviceDown();
      const { harness } = outage;
      const send = (userMessageId: string): Promise<unknown> =>
        harness.service
          .submit(queuedRequest(target, userMessageId), 'portal')
          .then(
            () => null,
            (error: unknown) => error,
          );

      expect(isBackgroundServiceNotRunning(await send('r1'))).toBe(true);
      await harness.flush();
      expect(queuedRowIds(harness)).toEqual([]);
      if (resendWhileDown) {
        expect(isBackgroundServiceNotRunning(await send(resendId))).toBe(true);
        await harness.flush();
        expect(queuedRowIds(harness)).toEqual([]);
      }

      outage.restore();
      await harness.flush();
      expect(outage.delivered).toEqual([]);
      expect(await send(resendId)).toBeNull();
      await harness.flush();
      harness.finishTurn(target);
      await harness.flush();

      expect(outage.delivered).toEqual([resendId]);
      expect(queuedRowIds(harness)).toEqual([]);
    },
  );
});

describe("a queued row whose chat's settings another host serves (CAN-10147)", () => {
  it('keeps the row, reads once and sends nothing', async () => {
    let reads = 0;
    const harness = createQueueHarness({
      readCommittedPluginSelections: () => {
        reads += 1;
        return Promise.reject(new TaskChatSettingsUnservedError());
      },
    });
    harness.service.hydratePersistedInput(
      queuedRequest(target, 'queued'),
      'queued',
      'desktop',
      1,
    );
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(reads).toBe(1);
    expect(harness.dispatches).toEqual([]);
    expect(queuedRowIds(harness)).toEqual(['queued']);
  });
});

describe('a queued row refused while main has not read the harness assignments (CAN-4706)', () => {
  afterEach(() => {
    resetModelHarnessReadStateForTests();
  });

  it.each([
    ['a transient', false, MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND],
    ['a persistent', true, MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR],
  ] as const)(
    'retires the row at once under %s unread, keeping its prompt, and sends the row behind it',
    async (_label, persistent, message) => {
      markModelHarnessAssignmentsUnread();
      const attempts: string[] = [];
      const delivered: string[] = [];
      const harness = createQueueHarness({
        dispatch: (request) => {
          attempts.push(request.userMessageId);
          if (request.userMessageId === 'gateway')
            return Promise.reject(
              new Error('send failed', {
                cause: new ModelHarnessAssignmentsRefusedBeforeSaveError(
                  persistent,
                ),
              }),
            );
          delivered.push(request.userMessageId);
          return Promise.resolve();
        },
      });
      for (const id of ['gateway', 'native'])
        harness.service.hydratePersistedInput(
          queuedRequest(target, id),
          id,
          'desktop',
          1,
        );
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      expect(attempts).toEqual(['gateway', 'native']);
      expect(delivered).toEqual(['native']);
      expect(queuedRowIds(harness)).toEqual([]);
      expect(
        harness.persisted.some(
          ({ mutation }) =>
            mutation?.type === 'cancel' &&
            mutation.request.userMessageId === 'gateway' &&
            mutation.keepPromptAsFailed === true &&
            mutation.lastErrorMessage === message,
        ),
      ).toBe(true);

      markModelHarnessAssignmentsRead();
      await harness.flush();
      expect(attempts).toEqual(['gateway', 'native']);
    },
  );
});

it.each(['accepted', 'unpaired', 'refused', 'save failed', 'stopped'] as const)(
  'retries a parked row only after an accepted Steer fallback (%s)',
  async (outcome) => {
    let paired = true;
    const attempts: string[] = [];
    const sent: string[] = [];
    const harness = createQueueHarness({
      dispatch: (request) => {
        attempts.push(request.userMessageId);
        if (attempts.length === 1)
          return Promise.reject(new TurnAuthPreflightBlockedError([]));
        sent.push(request.userMessageId);
        return Promise.resolve();
      },
      steerQueued: () => {
        if (outcome === 'refused')
          return Promise.reject(new Error('Steer refused'));
        if (outcome === 'unpaired') paired = false;
        if (outcome === 'save failed')
          harness.failNextPersistence(new Error('Restore failed'));
        if (outcome === 'stopped')
          harness.service.invalidatePendingInputOperations(target);
        return Promise.reject(
          Object.assign(new Error('Steering is no longer available.'), {
            fallback: 'ordinary',
          }),
        );
      },
    });
    const { service } = harness;
    for (const id of ['first', 'next'])
      service.hydratePersistedInput(
        queuedRequest(target, id),
        id,
        'desktop',
        1,
      );
    service.releaseInputOwnership(target);
    await harness.flush();
    expect(attempts).toEqual(['first']);
    const steer = service.steer(
      target,
      'first',
      {
        commandId: 'steer-first',
        outcome: 'applied',
        entityId: target.chatId,
      },
      undefined,
      () => paired,
    );
    if (outcome === 'accepted') {
      await expect(steer).resolves.toBe('applied');
      await harness.flush();
      expect(sent).toEqual(['first']);
      harness.finishTurn(target);
      await harness.flush();
      harness.finishTurn(target);
      await harness.flush();
      expect(sent).toEqual(['first', 'next']);
      expect(queuedRowIds(harness)).toEqual([]);
    } else {
      if (outcome === 'unpaired')
        await expect(steer).rejects.toBeInstanceOf(
          ChatSendAuthorizationRevokedError,
        );
      if (outcome === 'refused')
        await expect(steer).rejects.toThrow('Steer refused');
      if (outcome === 'save failed')
        await expect(steer).rejects.toThrow('Restore failed');
      if (outcome === 'stopped') await expect(steer).resolves.toBe('busy');
      service.releaseInputOwnership(target);
      await harness.flush();
      expect(attempts).toEqual(['first']);
      expect(queuedRowIds(harness)).toEqual(['first', 'next']);
    }
  },
);

it.each([
  [['ahead', 'steered', 'behind'], ['behind', 'late'], 0],
  [['ahead', 'steered', 'behind'], ['ahead', 'behind'], 1],
  [['ahead', 'steered', 'behind'], ['ahead', 'late'], 1],
  [['steered'], ['late'], 0],
])(
  'finds the place of a message taken from %j once %j wait (CAN-9908)',
  (before, waiting, place) => {
    expect(returnedPlace(before, 'steered', waiting)).toBe(place);
  },
);

it('puts a refused Steer back in front of the message that followed it (CAN-9908)', async () => {
  const sent: string[] = [];
  const harness = createQueueHarness({
    dispatch: (request) => {
      sent.push(request.userMessageId);
      return Promise.resolve();
    },
    steerQueued: async (_request, _queuedIds, _receipt, claimed) => {
      claimed();
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      throw Object.assign(new Error('Steer refused'), {
        returnedToQueue: true,
      });
    },
  });
  for (const id of ['first', 'steered', 'last'])
    harness.service.hydratePersistedInput(
      queuedRequest(target, id),
      id,
      'desktop',
      1,
    );
  await expect(
    harness.service.steer(target, 'steered', {
      commandId: 'steer',
      outcome: 'applied',
      entityId: target.chatId,
    }),
  ).rejects.toThrow('Steer refused');
  expect(sent).toEqual(['first']);
  expect(queuedRowIds(harness)).toEqual(['steered', 'last']);
});

describe("a controller's Run now (chat:queue-force) authority over a queued row (CAN-9227)", () => {
  type RemoteOutcome = 'park' | 'routing' | 'routing-revoke-a' | 'ok';

  interface RunNowScenario {
    harness: QueueHarness;
    attempts: string[];
    sent: string[];
    pairing: { sender: boolean; a: boolean; b: boolean };
    remoteRow: string;
    revokeBAtNextGuardedSave(): void;
    failNextGuardedSave(): void;
    failNextSave(): void;
    finishAndFlush(): Promise<void>;
  }

  async function runNowScenario(
    prePress: 'parked' | 'queued',
    outcomes: RemoteOutcome[],
    memory?: { held: boolean },
  ): Promise<RunNowScenario> {
    const attempts: string[] = [];
    const sent: string[] = [];
    const pairing = { sender: true, a: true, b: true };
    let revokeB = false;
    let failSave = false;
    let failAnySave = false;
    const harness = createQueueHarness({
      ...(memory && {
        memoryHold: {
          isHeld: (): boolean => memory.held,
          subscribe: (): (() => void) => (): void => undefined,
        },
      }),
      hasCommittedMessage: () => Promise.resolve(false),
      persistRuntime: (...args) =>
        new Promise<void>((resolve) => {
          const write = args[7];
          if (revokeB && write?.beforePublish) {
            revokeB = false;
            pairing.b = false;
          }
          if (failAnySave) {
            failAnySave = false;
            throw new Error('The queue could not be saved');
          }
          if (failSave && write?.beforePublish) {
            failSave = false;
            throw new Error('The queue could not be saved');
          }
          write?.beforePublish?.();
          resolve();
        }),
      dispatch: (request) => {
        if (request.userMessageId === 'remote' && !pairing.sender)
          return Promise.reject(new ChatSendAuthorizationRevokedError());
        attempts.push(request.userMessageId);
        const outcome =
          request.userMessageId === 'remote'
            ? (outcomes.shift() ?? 'ok')
            : 'ok';
        if (outcome === 'park')
          return Promise.reject(new TurnAuthPreflightBlockedError([]));
        if (outcome === 'routing-revoke-a') pairing.a = false;
        if (outcome !== 'ok')
          return Promise.reject(new AutoModelRoutingInProgressError());
        sent.push(`${request.userMessageId}:${request.text}`);
        return Promise.resolve();
      },
    });
    await harness.service.pauseForAuthentication(target, 'sign-in');
    await harness.service.submit(
      queuedRequest(target, 'remote'),
      'desktop',
      undefined,
      { canCommit: () => pairing.sender },
    );
    await harness.service.submit(queuedRequest(target, 'next'), 'desktop');
    if (prePress === 'parked') {
      outcomes.unshift('park');
      harness.service.releaseAuthenticationPause(target, 'sign-in');
      await harness.flush();
      expect(attempts).toEqual(['remote']);
    }
    const [remoteRow = ''] = queuedRowIds(harness);
    return {
      harness,
      attempts,
      sent,
      pairing,
      remoteRow,
      revokeBAtNextGuardedSave: (): void => {
        revokeB = true;
      },
      failNextGuardedSave: (): void => {
        failSave = true;
      },
      failNextSave: (): void => {
        failAnySave = true;
      },
      finishAndFlush: async (): Promise<void> => {
        harness.finishTurn(target);
        await harness.flush();
      },
    };
  }

  const runNow = (
    scenario: RunNowScenario,
    controller?: 'a' | 'b',
  ): Promise<unknown> =>
    controller
      ? scenario.harness.service.force(
          target,
          scenario.remoteRow,
          undefined,
          undefined,
          () => scenario.pairing[controller],
        )
      : scenario.harness.service.force(target, scenario.remoteRow);

  async function putBackByA(scenario: RunNowScenario): Promise<void> {
    await expect(runNow(scenario, 'a')).rejects.toBeInstanceOf(
      AutoModelRoutingInProgressError,
    );
  }

  function neverSaved(scenario: RunNowScenario): void {
    for (const write of scenario.harness.persisted)
      for (const row of write.queuedMessages ?? [])
        expect(row).not.toHaveProperty('runNowGrant');
  }

  it('1: sends the row when its dispatch commits, then the row behind it', async () => {
    const scenario = await runNowScenario('parked', ['ok']);
    await expect(runNow(scenario, 'a')).resolves.toBe('applied');
    await scenario.finishAndFlush();
    expect(scenario.attempts).toEqual(['remote', 'remote', 'next']);
  });

  it('2: keeps the grant through a retryable put-back, and sends on it', async () => {
    const scenario = await runNowScenario('parked', ['routing']);
    await putBackByA(scenario);
    expect(queuedRowIds(scenario.harness)).toEqual([
      scenario.remoteRow,
      expect.any(String),
    ]);
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote', 'remote', 'remote']);
    await scenario.finishAndFlush();
    expect(scenario.attempts).toEqual(['remote', 'remote', 'remote', 'next']);
  });

  it('3: voids the grant of an unpaired controller: a row parked before the press parks again, whole', async () => {
    const scenario = await runNowScenario('parked', ['routing']);
    await putBackByA(scenario);
    scenario.pairing.a = false;
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote', 'remote']);
    expect(queuedRowIds(scenario.harness)).toEqual([
      scenario.remoteRow,
      expect.any(String),
    ]);
    neverSaved(scenario);
    await expect(runNow(scenario)).resolves.toBe('applied');
    await scenario.finishAndFlush();
    expect(scenario.sent).toEqual(['remote:queued remote', 'next:queued next']);
  });

  it('4: voids the grant of an unpaired controller: a row queued before the press goes back to queue order', async () => {
    const scenario = await runNowScenario('queued', []);
    await expect(runNow(scenario, 'a')).resolves.toBe('busy');
    scenario.pairing.a = false;
    scenario.harness.service.releaseAuthenticationPause(target, 'sign-in');
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote']);
    await scenario.finishAndFlush();
    expect(scenario.attempts).toEqual(['remote', 'next']);
  });

  it.each([true, false])(
    "5: cancels a revoked sender's row unsent, whatever the controller (paired: %s), and sends the row behind it",
    async (controllerStays) => {
      const scenario = await runNowScenario('parked', ['routing']);
      await putBackByA(scenario);
      scenario.pairing.sender = false;
      scenario.pairing.a = controllerStays;
      await scenario.harness.flush();
      expect(scenario.attempts).toEqual(['remote', 'remote', 'next']);
      expect(queuedRowIds(scenario.harness)).toEqual([]);
    },
  );

  it.each([true, false])(
    "6: keeps A's grant when B's Run now is refused before its dequeue commits (A paired: %s)",
    async (aStays) => {
      const scenario = await runNowScenario('parked', ['routing']);
      await putBackByA(scenario);
      scenario.revokeBAtNextGuardedSave();
      await expect(runNow(scenario, 'b')).rejects.toBeInstanceOf(
        ChatSendAuthorizationRevokedError,
      );
      scenario.pairing.a = aStays;
      await scenario.harness.flush();
      expect(scenario.attempts).toEqual(
        aStays ? ['remote', 'remote', 'remote'] : ['remote', 'remote'],
      );
    },
  );

  it("6c: keeps A's grant when B's dequeue save fails before it commits", async () => {
    const scenario = await runNowScenario('parked', ['routing']);
    await putBackByA(scenario);
    scenario.failNextGuardedSave();
    await expect(runNow(scenario, 'b')).rejects.toThrow(
      'The queue could not be saved',
    );
    scenario.pairing.a = false;
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote', 'remote']);
  });

  it("7: B's committed Run now replaces A's grant", async () => {
    const scenario = await runNowScenario('parked', ['routing', 'routing']);
    await putBackByA(scenario);
    await expect(runNow(scenario, 'b')).rejects.toBeInstanceOf(
      AutoModelRoutingInProgressError,
    );
    scenario.pairing.a = false;
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote', 'remote', 'remote', 'remote']);
  });

  it('8: voids the grant of a controller unpaired during Auto routing at the next drain', async () => {
    const scenario = await runNowScenario('parked', ['routing-revoke-a']);
    await putBackByA(scenario);
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote', 'remote']);
    expect(queuedRowIds(scenario.harness)).toEqual([
      scenario.remoteRow,
      expect.any(String),
    ]);
  });

  it("9: an edit is its own action: it detaches the grant, and a grant can't come from a request", async () => {
    const scenario = await runNowScenario('parked', ['routing']);
    await putBackByA(scenario);
    scenario.pairing.a = false;
    await scenario.harness.service.edit({
      ...target,
      entryId: scenario.remoteRow,
      text: 'edited',
      runNowGrant: { controllerCheck: () => false, prePress: 'parked' },
    } as unknown as ChatQueueEditRequest);
    await scenario.harness.flush();
    expect(scenario.sent).toEqual(['remote:edited']);
    neverSaved(scenario);
  });

  it("9b: a local edit whose save fails leaves the row's grant, so an unpaired controller's grant is still void", async () => {
    const scenario = await runNowScenario('parked', ['routing']);
    await putBackByA(scenario);
    scenario.pairing.a = false;
    scenario.failNextSave();
    await expect(
      scenario.harness.service.edit({
        ...target,
        entryId: scenario.remoteRow,
        text: 'edited',
      }),
    ).rejects.toThrow('The queue could not be saved');
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote', 'remote']);
    expect(scenario.sent).toEqual([]);
    expect(queuedRowIds(scenario.harness)).toEqual([
      scenario.remoteRow,
      expect.any(String),
    ]);
  });

  it("10: this computer's own Run now ends any grant at its commit", async () => {
    const scenario = await runNowScenario('parked', ['routing', 'routing']);
    await putBackByA(scenario);
    await expect(runNow(scenario)).rejects.toBeInstanceOf(
      AutoModelRoutingInProgressError,
    );
    scenario.pairing.a = false;
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote', 'remote', 'remote', 'remote']);
  });

  it('11: a cancelled row takes its grant with it, and the row behind it is sent', async () => {
    const scenario = await runNowScenario('parked', ['routing']);
    await putBackByA(scenario);
    await expect(
      scenario.harness.service.cancel(target, scenario.remoteRow),
    ).resolves.toBe('applied');
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual(['remote', 'remote', 'next']);
  });

  it('12: a void grant hands its row back to the memory hold instead of sending it (CAN-11017)', async () => {
    const memory = { held: false };
    const scenario = await runNowScenario('queued', [], memory);
    await expect(runNow(scenario, 'a')).resolves.toBe('busy');
    memory.held = true;
    scenario.pairing.a = false;
    scenario.harness.service.releaseAuthenticationPause(target, 'sign-in');
    await scenario.harness.flush();
    expect(scenario.attempts).toEqual([]);
    expect(queuedRowIds(scenario.harness)).toEqual([
      scenario.remoteRow,
      expect.any(String),
    ]);
  });
});

function seed(harness: QueueHarness, count: number): void {
  for (let n = 1; n <= count; n += 1)
    harness.service.hydratePersistedInput(
      queuedRequest(target, `m${n}`),
      `row-${n}`,
      'desktop',
      n,
    );
}

describe('queued terminal delivery across a mode switch (CAN-8900)', () => {
  it('settles a stopped send whose terminal delivery found the chat left terminal mode, and retries it only without Stop (CAN-8900)', async () => {
    const run = async (stopped: boolean): Promise<number> => {
      const preparation = { cancelled: false, finish: (): void => undefined };
      let dispatched = 0;
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        dispatch: () => {
          dispatched += 1;
          if (stopped) preparation.cancelled = true;
          return Promise.reject(new AutoModelRoutingInProgressError());
        },
      });
      seed(harness, 1);
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      if (stopped) expect(queuedRowIds(harness)).toEqual([]);
      return dispatched;
    };
    await expect(run(true)).resolves.toBe(1);
    await expect(run(false)).resolves.toBeGreaterThan(1);
  });

  it.each([false, true])(
    "settles a Stop-ended agent send's accepted input as stopped, also across a deletion freeze that rolls back: %s (CAN-8900)",
    async (frozen) => {
      const preparation = { cancelled: false, finish: (): void => undefined };
      let deletion: { rollback: () => void } | undefined;
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        dispatch: () => {
          preparation.cancelled = true;
          return Promise.reject(new AutoModelRoutingInProgressError());
        },
      });
      const sender = {
        kind: 'bot' as const,
        botId: 'b',
        taskId: 't',
        chatId: 'c',
      };
      harness.service.hydratePersistedInput(
        {
          ...queuedRequest(target, 'agent-1'),
          agentSent: { sender, chatTitle: 'Sender', projectLabel: 'Sender' },
          agentSenderProvenance: {
            version: 1,
            capturedAt: '2026-01-01T00:00:00.000Z',
            acceptedInputId: 'agent-1',
            sender,
            owner: { kind: 'none' },
          },
        },
        'row-1',
        'desktop',
        1,
      );
      if (frozen)
        mockCancelRetainedTerminalAgentInput.mockImplementationOnce(() => {
          deletion = harness.service.beginWorktreeDeletion(
            target.projectId,
            target.worktreeId,
          );
          return Promise.resolve('not_found');
        });
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      deletion?.rollback();
      await harness.flush();
      expect(queuedRowIds(harness)).toEqual([]);
      expect(
        harness.persisted.flatMap((save) =>
          save.mutation?.type === 'settle-agent-input'
            ? [save.mutation.request.userMessageId]
            : [],
        ),
      ).toEqual(['agent-1']);
    },
  );
});

describe('Stop during queue recovery (CAN-9908)', () => {
  it.each(['dequeue', 'immediate'] as const)(
    'removes a returned prompt stopped during the %s recovery save',
    async (path) => {
      const preparations: { cancelled: boolean; finish: jest.Mock }[] = [];
      let live = false;
      const ended = jest.fn();
      const saved: string[][] = [];
      const delivered: string[] = [];
      const held = new Error('Background work');
      let first = true;
      const harness = createQueueHarness({
        beginTurnPreparation: () => {
          const preparation = { cancelled: false, finish: jest.fn() };
          preparations.push(preparation);
          return preparation;
        },
        hasNativeBackgroundWork: () => live,
        settleCancelledTurn: ended,
        dispatch: (request) => {
          if (first) {
            first = false;
            live = true;
            return Promise.reject(held);
          }
          delivered.push(request.userMessageId);
          return Promise.resolve();
        },
        isTurnHeldForBackgroundWorkError: (error) => error === held,
        persistRuntime: async (_target, ids, _active, mutation) => {
          saved.push([...ids]);
          if (mutation?.type !== 'return-prompt') return;
          await Promise.resolve();
          const firstAttempt = preparations[0];
          if (!firstAttempt) throw new Error('Missing preparation');
          firstAttempt.cancelled = true;
          harness.service.onTurnTerminal(target, 'cancelled');
        },
      });
      if (path === 'dequeue') {
        seed(harness, 1);
        harness.service.releaseInputOwnership(target);
      } else
        await harness.service.submit(queuedRequest(target, 'm1'), 'desktop');
      await harness.flush();
      expect(preparations).toHaveLength(1);
      expect(preparations[0]?.cancelled).toBe(true);
      expect(preparations[0]?.finish).toHaveBeenCalledTimes(1);
      expect(delivered).toEqual([]);
      const heldRows = queuedRowIds(harness);
      const heldSave = saved.at(-1);
      live = false;
      harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      expect(delivered).toEqual([]);
      expect(preparations).toHaveLength(1);
      expect(heldRows).toEqual([]);
      expect(heldSave).toEqual([]);
      expect(saved.some((ids) => ids.length === 1)).toBe(true);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(ended).toHaveBeenCalledWith(expect.objectContaining(target), 'm1');
      expect(saved.at(-1)).toEqual([]);
      expect(queuedRowIds(harness)).toEqual([]);
      expect(delivered).toEqual([]);
    },
  );

  it.each(['prompt commit', 'source check'] as const)(
    'propagates a rejected %s even when Stop races acceptance',
    async (stage) => {
      const preparation = { cancelled: false, finish: jest.fn() };
      const ended = jest.fn();
      const saved: string[][] = [];
      const failure = new Error('Rejected by ' + stage);
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        settleCancelledTurn: ended,
        persistRuntime: (
          _scope,
          ids,
          _active,
          _mutation,
          _rows,
          id,
          _inFlight,
          write,
        ) => {
          if (id === 'm1') {
            preparation.cancelled = true;
            write?.beforePublish?.();
          }
          saved.push([...ids]);
          return Promise.resolve();
        },
      });
      const prompt = jest.fn(() => Promise.reject(failure));
      await expect(
        harness.service.submit(queuedRequest(target, 'm1'), 'desktop', prompt, {
          beforeCommit: () => {
            if (preparation.cancelled && stage === 'source check')
              throw failure;
          },
        }),
      ).rejects.toBe(failure);
      expect(prompt).toHaveBeenCalledTimes(stage === 'prompt commit' ? 1 : 0);
      expect(ended).not.toHaveBeenCalled();
      expect(preparation.finish).toHaveBeenCalledTimes(1);
      expect(harness.dispatches).toEqual([]);
      expect(saved.at(-1)).toEqual([]);
      expect(queuedRowIds(harness)).toEqual([]);
    },
  );

  it('refuses to publish a guarded return after Stop', async () => {
    const preparation = { cancelled: false, finish: jest.fn() };
    const held = new Error('Background work');
    const saved: string[][] = [];
    const ended = jest.fn();
    const delivered: string[] = [];
    const harness = createQueueHarness({
      beginTurnPreparation: () => preparation,
      settleCancelledTurn: ended,
      dispatch: (request) => {
        if (!preparation.cancelled) return Promise.reject(held);
        delivered.push(request.userMessageId);
        return Promise.resolve();
      },
      isTurnHeldForBackgroundWorkError: (error) => error === held,
      persistRuntime: async (
        _scope,
        ids,
        _active,
        mutation,
        _rows,
        _id,
        _inFlight,
        write,
      ) => {
        if (mutation?.type === 'return-prompt') {
          await Promise.resolve();
          preparation.cancelled = true;
          harness.service.onTurnTerminal(target, 'cancelled');
          write?.beforePublish?.();
        }
        saved.push([...ids]);
      },
    });
    await harness.service.submit(
      queuedRequest(target, 'm1'),
      'desktop',
      undefined,
      {
        beforeCommit: () => undefined,
      },
    );
    await harness.flush();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]);
    expect(saved.flat()).toEqual([]);
    expect(queuedRowIds(harness)).toEqual([]);
  });

  it.each(['plugin rewrite', 'failed cancel', 'failed setup'] as const)(
    'a Stop survives a %s during prompt return',
    async (race) => {
      const returning = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const rollback = Promise.withResolvers<void>();
      const ended = jest.fn();
      const saved: string[][] = [];
      const delivered: string[] = [];
      const held = new Error('Background work');
      let first = true;
      const preparation = { cancelled: false, finish: jest.fn() };
      const harness = createQueueHarness({
        beginTurnPreparation: () =>
          first ? preparation : { cancelled: false, finish: jest.fn() },
        settleCancelledTurn: ended,
        dispatch: (request) => {
          if (first) {
            first = false;
            return Promise.reject(held);
          }
          delivered.push(request.userMessageId);
          return Promise.resolve();
        },
        isTurnHeldForBackgroundWorkError: (error) => error === held,
        persistRuntime: async (_target, ids, _active, mutation) => {
          if (mutation?.type === 'return-prompt') {
            returning.resolve();
            await resume.promise;
          }
          if (
            mutation?.type === 'cancel' ||
            mutation?.type === 'end-setup-held'
          ) {
            await rollback.promise;
            throw new Error('Competing save failed');
          }
          saved.push([...ids]);
        },
      });
      const { service } = harness;
      const sending = service.submit(queuedRequest(target, 'm1'), 'desktop');
      await returning.promise;
      preparation.cancelled = true;
      service.onTurnTerminal(target, 'cancelled');
      let competing: Promise<unknown> | undefined;
      if (race === 'plugin rewrite')
        service.updateQueuedPluginSelections(target, undefined, true);
      else if (race === 'failed cancel')
        competing = service.cancel(target, 'entry-1');
      else {
        service.holdForWorktreeSetup(target, 'setup');
        competing = service.takeWorktreeSetupHeldSends(target, 'failed');
      }
      resume.resolve();
      await sending;
      expect(preparation.finish).toHaveBeenCalledTimes(1);
      rollback.resolve();
      if (competing)
        await expect(competing).rejects.toThrow('Competing save failed');
      if (race === 'failed setup') service.releaseWorktreeSetupHold(target);
      service.releaseInputOwnership(target);
      await harness.flush();
      expect(delivered).toEqual([]);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(saved.at(-1)).toEqual([]);
      expect(queuedRowIds(harness)).toEqual([]);
      await service.submit(queuedRequest(target, 'm2'), 'desktop');
      expect(delivered).toEqual(['m2']);
    },
  );

  it.each(['delete', 'dispose'] as const)(
    'wakes withdrawal on %s while a move is blocked',
    async (action) => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const harness = createQueueHarness({
        persistRuntime: async (_scope, _ids, _active, mutation) => {
          if (mutation?.type !== 'move') return;
          entered.resolve();
          await resume.promise;
        },
      });
      const { service } = harness;
      seed(harness, 2);
      const moving = service.move(target, 'row-2', 'row-1');
      await entered.promise;
      const reply = jest.fn();
      const withdrawing = service
        .withdrawQueuedUserMessage(target, 'm1')
        .then(reply);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (action === 'delete')
        service
          .beginWorktreeDeletion(target.projectId, target.worktreeId)
          .commit();
      else service.resetForTests();
      seed(harness, 1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      try {
        expect(reply).toHaveBeenCalledWith('not_found');
        expect(queuedRowIds(harness)).toEqual(['row-1']);
        expect(harness.dispatches).toEqual([]);
      } finally {
        resume.resolve();
        await moving;
        await withdrawing;
      }
    },
  );

  it.each(['commit', 'rollback'] as const)(
    'releases the stopped watcher once on deletion %s',
    async (action) => {
      const preparation = { cancelled: false, finish: jest.fn() };
      const release = jest.fn();
      const ended = jest.fn();
      const saves: string[][] = [];
      let atDeletion = 0;
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        releaseWatcherAuthority: release,
        checkWatcherIngress: () => Promise.resolve({ allowed: true as const }),
        settleCancelledTurn: ended,
        persistRuntime: async (
          _scope,
          ids,
          _active,
          _mutation,
          _rows,
          _id,
          inFlight,
        ) => {
          saves.push([...ids]);
          if (!inFlight) return;
          const deletion = harness.service.beginWorktreeDeletion(
            target.projectId,
            target.worktreeId,
          );
          preparation.cancelled = true;
          await Promise.resolve();
          atDeletion = saves.length;
          deletion[action]();
        },
      });
      harness.service.hydratePersistedInput(
        {
          ...queuedRequest(target, 'm1'),
          watcherFired: { kind: 'Wakeup' },
          watcherDeliveryId: 'watcher-1',
        },
        'row-1',
        'desktop',
        1,
      );
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      expect(release.mock.calls).toEqual([['watcher-1']]);
      expect(ended).toHaveBeenCalledTimes(action === 'commit' ? 0 : 1);
      expect(harness.dispatches).toEqual([]);
      expect(queuedRowIds(harness)).toEqual([]);
      expect(saves.at(-1)).toEqual([]);
      if (action === 'commit') expect(saves).toHaveLength(atDeletion);
    },
  );

  it.each(['preflight', 'prompt lookup'] as const)(
    'retires the stopped row instead of retrying it after %s',
    async (stage) => {
      const preparation = { cancelled: false, finish: jest.fn() };
      const failure = new Error('refused');
      const ended = jest.fn();
      const attempts: string[] = [];
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        settleCancelledTurn: ended,
        dispatch: (request) => {
          attempts.push(request.userMessageId);
          if (stage === 'preflight') preparation.cancelled = true;
          return Promise.reject(failure);
        },
        isTurnAuthPreflightRefusal: () => stage === 'preflight',
        hasCommittedMessage: () => {
          preparation.cancelled = true;
          return Promise.resolve(false);
        },
      });
      seed(harness, 1);
      harness.service.releaseInputOwnership(target);
      await harness.flush();
      const removed = harness.persisted.findIndex(
        (save) => save.inFlight?.id === 'row-1',
      );
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(
        harness.persisted
          .slice(removed)
          .flatMap((save) => save.queuedMessageIds),
      ).not.toContain('row-1');
      expect(queuedRowIds(harness)).toEqual([]);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(ended).toHaveBeenCalledWith(expect.objectContaining(target), 'm1');
      expect(harness.persisted.at(-1)?.queuedMessageIds).toEqual([]);
      expect(harness.persisted.at(-1)?.inFlight).toBeUndefined();
      harness.service.onTurnTerminal(target, 'cancelled');
      await harness.flush();
      expect(attempts).toEqual(['m1']);
    },
  );
});

describe('CAN-11106: which queued rows wait for memory', () => {
  it('counts a queued user row as held only while memory is held', async () => {
    const memory = { held: true };
    const attempts: string[] = [];
    const harness = createQueueHarness({
      memoryHold: {
        isHeld: (): boolean => memory.held,
        subscribe: (): (() => void) => (): void => undefined,
      },
      dispatch: (request) => {
        attempts.push(request.userMessageId);
        return Promise.resolve();
      },
    });
    await harness.service.submit(queuedRequest(target, 'typed'), 'desktop');
    await harness.flush();
    const [typedRow = ''] = queuedRowIds(harness);
    expect(attempts).toEqual([]);
    expect(harness.service.holdsRowForMemory(target, typedRow)).toBe(true);
    expect(harness.service.holdsRowForMemory(target, 'no-such-row')).toBe(
      false,
    );
    expect(
      harness.service.holdsRowForMemory(
        { ...target, chatId: 'other-chat' },
        typedRow,
      ),
    ).toBe(false);

    memory.held = false;
    expect(harness.service.holdsRowForMemory(target, typedRow)).toBe(false);
  });
});
