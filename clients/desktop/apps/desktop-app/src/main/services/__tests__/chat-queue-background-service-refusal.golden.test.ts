import {
  RemoteOperationService,
  type OperationLedgerTransport,
  type OwnerLiveness,
} from '@canopy/core-runtime/node/operations';
import {
  BackgroundServiceRefusedBeforeSaveError,
  isBackgroundServiceNotRunning,
} from '../../agent-runs/background-service-refusal';
import { TurnWorkerUnavailableError } from '../../agent-runs/turn-runs';
import { TaskChatSettingsUnservedError } from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import { OrdinarySteerFallbackError } from '../chat-input-delivery-coordinator';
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

// An agent's retained terminal input is withdrawn through the chat state
// service; its other members aren't reached here (CAN-8900).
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

/*
 * CAN-6986: a send no background service could admit is refused, and Try
 * again never delivers it twice. Home's first send is refused without a queue
 * row, so its retry is the only send. A row refused while draining stays
 * queued, and each message is delivered once when the service is back.
 */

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
  /** Every dispatch, refused or not, by user message id. */
  attempts: string[];
  /** Dispatches the service admitted. */
  delivered: string[];
  restore(): void;
}

async function serviceDown(
  refused: 'after save' | 'before save' = 'after save',
): Promise<ServiceOutage> {
  const late = await lateAdmission();
  // A Cowork, Bot or Pipeline Editor row is refused before its prompt is
  // saved; a worktree row's turn can also fail at admission after it.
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

  // Another device that can't read the refusal gets a failed call and sends
  // again, with the same message or a new one.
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

// CAN-10147: under the daemon chat route a served chat's committed plugins are
// not main's to read. The refusal parks the row once instead of re-draining
// it every 500 ms, and nothing is sent.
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

// CAN-4706: a row refused because main hasn't read the model harness
// assignments is retired at once with the refusal, never parked, so later
// sends to the chat are not held behind it. Its prompt stays as a failed turn
// (CAN-10446), for the user to resend after the read.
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

      // Never parked: the first read retries nothing.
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
        return Promise.reject(new OrdinarySteerFallbackError());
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

describe("a controller's Run now (chat:queue-force) authority over a queued row (CAN-9227)", () => {
  /** What the next dispatch of the remote row does. */
  type RemoteOutcome = 'park' | 'routing' | 'routing-revoke-a' | 'ok';

  interface RunNowScenario {
    harness: QueueHarness;
    attempts: string[];
    sent: string[];
    pairing: { sender: boolean; a: boolean; b: boolean };
    remoteRow: string;
    /** The next guarded save unpairs B first, as a refusal at commit. */
    revokeBAtNextGuardedSave(): void;
    /** The next guarded save fails, for a reason other than pairing. */
    failNextGuardedSave(): void;
    /** The next save of any kind fails. */
    failNextSave(): void;
    finishAndFlush(): Promise<void>;
  }

  /**
   * A remote sender's row and a local row behind it, through the queue's
   * real refusal order: a guarded save runs its pairing check at the write
   * boundary, as the chat state service does, and the dispatch checks the
   * row's own sender. A `parked` row was parked (an auth-preflight refusal)
   * before any Run now; a `queued` row waits behind a sign-in pause.
   */
  async function runNowScenario(
    prePress: 'parked' | 'queued',
    outcomes: RemoteOutcome[],
  ): Promise<RunNowScenario> {
    const attempts: string[] = [];
    const sent: string[] = [];
    const pairing = { sender: true, a: true, b: true };
    let revokeB = false;
    let failSave = false;
    let failAnySave = false;
    const harness = createQueueHarness({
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
        // As the final dispatcher does, a send whose own sender is no longer
        // paired is refused (this harness binds no turn ownership, so the
        // queue issues it no dispatch authorization to refuse with).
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

  /** A's Run now, put back by an Auto routing retry: A's grant attaches. */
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
    // Parked and whole: the row behind it waits, as behind any park.
    expect(queuedRowIds(scenario.harness)).toEqual([
      scenario.remoteRow,
      expect.any(String),
    ]);
    neverSaved(scenario);
    // This computer's own Run now then sends both.
    await expect(runNow(scenario)).resolves.toBe('applied');
    await scenario.finishAndFlush();
    expect(scenario.sent).toEqual(['remote:queued remote', 'next:queued next']);
  });

  it('4: voids the grant of an unpaired controller: a row queued before the press goes back to queue order', async () => {
    const scenario = await runNowScenario('queued', []);
    // The press commits its dequeue, then the sign-in pause puts it back.
    await expect(runNow(scenario, 'a')).resolves.toBe('busy');
    scenario.pairing.a = false;
    scenario.harness.service.releaseAuthenticationPause(target, 'sign-in');
    await scenario.harness.flush();
    // Sent on its own sender's authority, as without the press.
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
      // A's grant still holds the row: sent on it while A is paired, parked
      // again once A unpairs. B's refused press changed nothing.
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
    // A's grant, not B's, still holds the row: it is void, so the row parks.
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
    // B's grant holds the row now, and B is still paired.
    expect(scenario.attempts).toEqual(['remote', 'remote', 'remote', 'remote']);
  });

  it('8: voids the grant of a controller unpaired during Auto routing at the next drain', async () => {
    // The routed model's save is held to the same check in CAN-9216 (PR 2).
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
      // A forged grant is ignored: none is taken from a request.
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
    // The edit never happened, so A's void grant parks the row again, whole.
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

// A queued terminal delivery across a chat mode switch, a Stop and a
// controller's Run now (CAN-8900). Moved here when its queue arbitration
// qualification was retired (#12066).
describe('queued terminal delivery across a mode switch (CAN-8900)', () => {
  it('settles a stopped send whose terminal delivery found the chat left terminal mode, and retries it only without Stop (CAN-8900)', async () => {
    // Delivery found the chat native and sent nothing; it asks the queue to
    // drain the row again. A Stop that landed between the two reads wins.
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
      // A worktree deletion freezes the queue as the Stop settles, before
      // its saves run.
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
