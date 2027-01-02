import { standIn } from '@canopy/core-runtime/platform/testing';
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
import { ChatSendAuthorizationRevokedError } from '../chat-dispatch-authorization';
import { TurnAuthPreflightBlockedError } from '../../lib/auth-preflight-error';
import { ChatScopeDeletingError } from '../chat-scope-lifecycle';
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

function rowIds(harness: QueueHarness): string[] {
  return harness.service
    .getWorktreeSnapshots('ws-1', 'wt-1')
    .filter((event) => event.chatId === 'chat-1')
    .flatMap((event) => event.queue.map((message) => message.id));
}

async function drain(harness: QueueHarness, ...ids: string[]): Promise<void> {
  ids.forEach((id, index) =>
    harness.service.hydratePersistedInput(
      queuedRequest(target, id),
      id,
      'desktop',
      index + 1,
    ),
  );
  harness.service.releaseInputOwnership(target);
  await harness.flush();
}

async function finishTurn(harness: QueueHarness): Promise<void> {
  harness.finishTurn(target);
  await harness.flush();
}

describe('sending while the background service is down', () => {
  function serviceDown(refusal: Error): {
    harness: QueueHarness;
    attempts: string[];
    delivered: string[];
    service: { down: boolean };
  } {
    const attempts: string[] = [];
    const delivered: string[] = [];
    const service = { down: true };
    const harness = createQueueHarness({
      dispatch: (request) => {
        attempts.push(request.userMessageId);
        if (service.down) return Promise.reject(refusal);
        delivered.push(request.userMessageId);
        return Promise.resolve();
      },
    });
    return { harness, attempts, delivered, service };
  }

  it.each([
    ['desktop', 'the same message', 'm1'],
    ['portal', 'a new message', 'm2'],
  ] as const)(
    'refuses each send without queueing it, and delivers a retry from %s as %s once',
    async (origin, _name, retryId) => {
      const { harness, attempts, delivered, service } = serviceDown(
        await lateAdmission(),
      );
      for (const id of ['m1', retryId]) {
        const refused = await harness.service
          .submit(queuedRequest(target, id), origin)
          .catch((error: unknown) => error);
        expect(isBackgroundServiceNotRunning(refused)).toBe(true);
        await harness.flush();
        expect(rowIds(harness)).toEqual([]);
      }
      service.down = false;
      await harness.flush();
      expect(delivered).toEqual([]);
      await harness.service.submit(queuedRequest(target, retryId), origin);
      await harness.flush();
      await finishTurn(harness);
      expect(attempts).toEqual(['m1', retryId, retryId]);
      expect(delivered).toEqual([retryId]);
      expect(rowIds(harness)).toEqual([]);
    },
  );

  it.each(['after', 'before'])(
    'keeps a queued message refused %s it was saved, and delivers it once, in order',
    async (saved) => {
      const late = await lateAdmission();
      const { harness, attempts, delivered, service } = serviceDown(
        saved === 'before'
          ? new BackgroundServiceRefusedBeforeSaveError(late.cause)
          : late,
      );
      await drain(harness, 'queued');
      expect(attempts).toEqual(['queued']);
      expect(rowIds(harness)).toEqual(['queued']);
      service.down = false;
      await harness.service.submit(queuedRequest(target, 'next'), 'desktop');
      await harness.flush();
      await finishTurn(harness);
      await finishTurn(harness);
      expect(delivered).toEqual(['queued', 'next']);
      expect(rowIds(harness)).toEqual([]);
    },
  );
});

it("keeps a queued message, without trying again, while another device holds the chat's settings", async () => {
  let reads = 0;
  const harness = createQueueHarness({
    readCommittedPluginSelections: () => {
      reads += 1;
      return Promise.reject(new TaskChatSettingsUnservedError());
    },
  });
  await drain(harness, 'queued');
  expect(reads).toBe(1);
  expect(harness.dispatches).toEqual([]);
  expect(rowIds(harness)).toEqual(['queued']);
});

it.each([
  ['not read yet', false, MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND],
  ['damaged', true, MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR],
] as const)(
  'fails a queued message once, keeping its text, when model settings are %s, and sends the next',
  async (_name, persistent, lastErrorMessage) => {
    markModelHarnessAssignmentsUnread();
    const attempts: string[] = [];
    const cause = new ModelHarnessAssignmentsRefusedBeforeSaveError(persistent);
    const harness = createQueueHarness({
      dispatch: ({ userMessageId }) => {
        attempts.push(userMessageId);
        return userMessageId === 'gateway'
          ? Promise.reject(new Error('send failed', { cause }))
          : Promise.resolve();
      },
    });
    await drain(harness, 'gateway', 'native');
    markModelHarnessAssignmentsRead();
    await harness.flush();
    resetModelHarnessReadStateForTests();
    expect(attempts).toEqual(['gateway', 'native']);
    expect(rowIds(harness)).toEqual([]);
    const ofGateway: unknown = expect.objectContaining({
      userMessageId: 'gateway',
    });
    expect(harness.persisted.map(({ mutation }) => mutation)).toContainEqual(
      expect.objectContaining({
        type: 'cancel',
        request: ofGateway,
        keepPromptAsFailed: true,
        lastErrorMessage,
      }),
    );
  },
);

it.each([
  ['falls back to an ordinary send', undefined],
  ['loses its pairing', ChatSendAuthorizationRevokedError],
  ['is refused', 'Steer refused'],
  ['cannot be saved', 'Restore failed'],
  ['is stopped', undefined],
] as const)(
  'sends a message parked for sign-in after Steer only when it was accepted: Steer %s',
  async (outcome, error) => {
    let paired = true;
    const attempts: string[] = [];
    const harness = createQueueHarness({
      dispatch: (request) => {
        attempts.push(request.userMessageId);
        return attempts.length === 1
          ? Promise.reject(new TurnAuthPreflightBlockedError([]))
          : Promise.resolve();
      },
      steerQueued: () => {
        if (outcome === 'is refused')
          return Promise.reject(new Error('Steer refused'));
        if (outcome === 'loses its pairing') paired = false;
        if (outcome === 'cannot be saved')
          harness.failNextPersistence(new Error('Restore failed'));
        if (outcome === 'is stopped')
          harness.service.invalidatePendingInputOperations(target);
        return Promise.reject(
          Object.assign(new Error('Steering is no longer available.'), {
            fallback: 'ordinary',
          }),
        );
      },
    });
    await drain(harness, 'first', 'next');
    expect(attempts).toEqual(['first']);
    const steer = harness.service.steer(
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
    if (error) await expect(steer).rejects.toThrow(error);
    else
      await expect(steer).resolves.toBe(
        outcome === 'is stopped' ? 'busy' : 'applied',
      );
    const accepted = outcome === 'falls back to an ordinary send';
    if (!accepted) harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(attempts).toEqual(accepted ? ['first', 'first'] : ['first']);
    if (accepted) {
      await finishTurn(harness);
      await finishTurn(harness);
      expect(attempts).toEqual(['first', 'first', 'next']);
    }
    expect(rowIds(harness)).toEqual(accepted ? [] : ['first', 'next']);
  },
);

it.each([
  ['behind the one still waiting', false, [], 'first steered last'],
  ['in front of the next once the first is sent', true, [], 'steered last'],
  ['after the only one left', false, ['last'], 'first steered late'],
  ['in front of a later one', true, ['last'], 'steered late'],
])(
  'puts a message whose Steer was refused after it was taken back %s',
  async (_name, sendsFirst, cancelled, left) => {
    const sent: string[] = [];
    const harness = createQueueHarness({
      dispatch: ({ userMessageId }) => {
        sent.push(userMessageId);
        return Promise.resolve();
      },
      steerQueued: async (_request, _queuedIds, _receipt, claimed) => {
        claimed();
        for (const id of cancelled) {
          await harness.service.cancel(target, id);
          harness.service.hydratePersistedInput(
            queuedRequest(target, 'late'),
            'late',
            'desktop',
            4,
          );
        }
        if (sendsFirst) {
          harness.service.releaseInputOwnership(target);
          await harness.flush();
        }
        throw Object.assign(new Error('Steer refused'), {
          returnedToQueue: true,
        });
      },
    });
    if (!sendsFirst)
      await harness.service.pauseForAuthentication(target, 'sign-in');
    ['first', 'steered', 'last'].forEach((id, index) =>
      harness.service.hydratePersistedInput(
        queuedRequest(target, id),
        id,
        'desktop',
        index + 1,
      ),
    );
    await expect(
      harness.service.steer(target, 'steered', {
        commandId: 'steer',
        outcome: 'applied',
        entityId: target.chatId,
      }),
    ).rejects.toThrow('Steer refused');
    expect(sent).toEqual(sendsFirst ? ['first'] : []);
    expect(rowIds(harness).join(' ')).toBe(left);
  },
);

describe('Run now from a paired device', () => {
  it.each([
    [
      'sends the message, then the next',
      'parked | ok | a:applied finish | remote remote next | 0',
    ],
    [
      'still counts after a retry',
      'parked | retry | a:retry flush finish | remote remote remote next | 0',
    ],
    [
      'can be repeated here after the device is unpaired',
      'parked | retry | a:retry -a flush me:applied finish | remote remote remote next | 0',
    ],
    [
      'ends when the device is unpaired while a model is chosen',
      'parked | retry-a | a:retry flush | remote remote | 2',
    ],
    [
      'leaves an unparked message in its place once the device is unpaired',
      'queued |  | a:busy -a signed-in finish | remote next | 0',
    ],
    [
      'never sends for a sender who was unpaired',
      'parked | retry | a:retry -sender flush | remote remote next | 0',
    ],
    [
      'never sends when sender and device were both unpaired',
      'parked | retry | a:retry -sender -a flush | remote remote next | 0',
    ],
    [
      'still counts after another device was refused',
      'parked | retry | a:retry b:revoked flush | remote remote remote | 1',
    ],
    [
      'is not replaced by a device that was refused',
      'parked | retry | a:retry b:revoked -a flush | remote remote | 2',
    ],
    [
      'is not replaced when the other press was not saved',
      'parked | retry | a:retry b:unsaved -a flush | remote remote | 2',
    ],
    [
      'is replaced by another paired device',
      'parked | retry retry | a:retry b:retry -a flush | remote remote remote remote | 1',
    ],
    [
      'is replaced by a press on this computer',
      'parked | retry retry | a:retry me:retry -a flush | remote remote remote remote | 1',
    ],
    [
      'gives way to an edit made here',
      'parked | retry | a:retry -a edit flush | remote remote edited | 1',
    ],
    [
      'is unchanged by an edit that was not saved',
      'parked | retry | a:retry -a edit:unsaved flush | remote remote | 2',
    ],
    [
      'goes away with a cancelled message',
      'parked | retry | a:retry cancel flush | remote remote next | 0',
    ],
    [
      'does not beat low memory once the device is unpaired',
      'queued |  | a:busy low-memory -a signed-in |  | 2',
    ],
  ])('%s', async (_name, flow) => {
    const [before, answers = '', steps = '', sent, left] = flow.split(/ ?\| ?/);
    const outcomes = answers.split(' ');
    const attempts: string[] = [];
    const saved: unknown[] = [];
    const paired = { sender: true, a: true, b: true };
    const next = { revokeB: false, failGuarded: false, fail: false };
    let lowMemory = false;
    const unsaved = 'The queue could not be saved';
    const harness = createQueueHarness({
      memoryHold: {
        isHeld: () => lowMemory,
        subscribe: () => (): undefined => undefined,
      },
      hasCommittedMessage: () => Promise.resolve(false),
      persistRuntime: (...args) =>
        new Promise((resolve) => {
          const guard = args[7]?.beforePublish;
          saved.push(...(args[4] ?? []));
          if (guard && next.revokeB) paired.b = false;
          if (next.fail || (guard && next.failGuarded)) {
            next.fail = next.failGuarded = false;
            throw new Error(unsaved);
          }
          guard?.();
          resolve();
        }),
      dispatch: ({ userMessageId, text }) => {
        const remote = userMessageId === 'remote';
        if (remote && !paired.sender)
          return Promise.reject(new ChatSendAuthorizationRevokedError());
        attempts.push(text === 'edited' ? text : userMessageId);
        const outcome = remote ? (outcomes.shift() ?? 'ok') : 'ok';
        if (outcome === 'park')
          return Promise.reject(new TurnAuthPreflightBlockedError([]));
        if (outcome === 'retry-a') paired.a = false;
        return outcome.startsWith('retry')
          ? Promise.reject(new ChatScopeDeletingError())
          : Promise.resolve();
      },
    });
    const { service } = harness;
    await service.pauseForAuthentication(target, 'sign-in');
    await service.submit(
      queuedRequest(target, 'remote'),
      'desktop',
      undefined,
      { canCommit: () => paired.sender },
    );
    await service.submit(queuedRequest(target, 'next'), 'desktop');
    const signedIn = (): Promise<void> => {
      service.releaseAuthenticationPause(target, 'sign-in');
      return harness.flush();
    };
    if (before === 'parked') {
      outcomes.unshift('park');
      await signedIn();
      expect(attempts).toEqual(['remote']);
    }
    const [entryId = ''] = rowIds(harness);
    const withForgedGrant = {
      ...target,
      entryId,
      text: 'edited',
      runNowGrant: {
        controllerCheck: (): boolean => false,
        prePress: 'parked',
      },
    };
    const forged = standIn<ChatQueueEditRequest>(withForgedGrant);

    for (const step of steps.split(' ')) {
      const [who, result] = step.split(':');
      if (who === 'a' || who === 'b' || who === 'me') {
        next.revokeB = result === 'revoked';
        next.failGuarded = result === 'unsaved';
        const press = service.force(
          target,
          entryId,
          undefined,
          undefined,
          who === 'me' ? undefined : (): boolean => paired[who],
        );
        if (result === 'retry')
          await expect(press).rejects.toBeInstanceOf(ChatScopeDeletingError);
        else if (result === 'revoked')
          await expect(press).rejects.toBeInstanceOf(
            ChatSendAuthorizationRevokedError,
          );
        else if (result === 'unsaved')
          await expect(press).rejects.toThrow(unsaved);
        else await expect(press).resolves.toBe(result);
      } else if (step === 'edit') await service.edit(forged);
      else if (step === 'edit:unsaved') {
        next.fail = true;
        await expect(service.edit(forged)).rejects.toThrow(unsaved);
      } else if (step === 'cancel')
        await expect(service.cancel(target, entryId)).resolves.toBe('applied');
      else if (step === '-a') paired.a = false;
      else if (step === '-sender') paired.sender = false;
      else if (step === 'low-memory') lowMemory = true;
      else if (step === 'signed-in') await signedIn();
      else if (step === 'finish') await finishTurn(harness);
      else await harness.flush();
    }

    expect(attempts.join(' ')).toBe(sent);
    expect(rowIds(harness)).toHaveLength(Number(left));
    expect(saved.length).toBeGreaterThan(0);
    for (const row of saved) expect(row).not.toHaveProperty('runNowGrant');
  });
});

describe('pressing Stop on a message still being sent', () => {
  const held = new Error('Background work');

  it.each([
    ['its send is put off', 'queued', 'retry'],
    ['sign-in is checked', 'queued', 'preflight'],
    ['it is looked up', 'queued', 'lookup'],
    ['it goes back to the queue', 'queued', 'return'],
    ['it goes back to the queue', 'new', 'return'],
    ['it goes back to the queue', 'guarded', 'return'],
  ])('while %s ends it for good (%s message)', async (_name, kind, stage) => {
    const preparation = { cancelled: false, finish: jest.fn() };
    const ended = jest.fn();
    const attempts: string[] = [];
    let saved: readonly string[] | undefined;
    const snapshots: { ids: string[]; inFlight?: string }[] = [];
    let working = stage === 'return';
    const harness = createQueueHarness({
      beginTurnPreparation: () => preparation,
      settleCancelledTurn: ended,
      hasNativeBackgroundWork: () => attempts.length > 0 && working,
      isTurnHeldForBackgroundWorkError: (error) => error === held,
      isTurnAuthPreflightRefusal: () => stage === 'preflight',
      ...(stage === 'lookup' && {
        hasCommittedMessage: (): Promise<boolean> => {
          preparation.cancelled = true;
          return Promise.resolve(false);
        },
      }),
      dispatch: ({ userMessageId }) => {
        attempts.push(userMessageId);
        if (stage === 'retry' || stage === 'preflight')
          preparation.cancelled = true;
        if (stage === 'return') return Promise.reject(held);
        return Promise.reject(
          stage === 'retry'
            ? new ChatScopeDeletingError()
            : new Error('refused'),
        );
      },
      persistRuntime: async (
        ...[, ids, , mutation, , , inFlight, write]
      ): Promise<void> => {
        if (mutation?.type === 'return-prompt') {
          await Promise.resolve();
          preparation.cancelled = true;
          harness.service.onTurnTerminal(target, 'cancelled');
          write?.beforePublish?.();
        }
        saved = ids;
        snapshots.push({ ids: [...ids], inFlight: inFlight?.id });
      },
    });
    if (kind === 'queued') await drain(harness, 'm1');
    else
      await harness.service.submit(
        queuedRequest(target, 'm1'),
        'desktop',
        undefined,
        kind === 'guarded'
          ? { beforeCommit: (): undefined => undefined }
          : undefined,
      );
    await harness.flush();
    working = false;
    if (stage === 'return')
      harness.service.onNativeBackgroundWorkChanged('ws-1/wt-1/chat-1');
    else harness.service.onTurnTerminal(target, 'cancelled');
    harness.service.releaseInputOwnership(target);
    await harness.flush();
    expect(attempts).toEqual(['m1']);
    expect(rowIds(harness)).toEqual([]);
    expect(saved).toEqual([]);
    if (stage === 'preflight' || stage === 'lookup') {
      const removed = snapshots.findIndex(
        (save): boolean => save.inFlight === 'm1',
      );
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(
        snapshots.slice(removed).flatMap((save): string[] => save.ids),
      ).not.toContain('m1');
      expect(snapshots.at(-1)?.inFlight).toBeUndefined();
    }
    expect(ended.mock.calls).toEqual([[expect.objectContaining(target), 'm1']]);
    expect(preparation.finish).toHaveBeenCalledTimes(1);
  });

  it.each(['a plugin change', 'a failed cancel', 'a failed setup'])(
    'survives %s while the message goes back, and the next one is sent',
    async (race) => {
      const returning = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const rollback = Promise.withResolvers<void>();
      const ended = jest.fn();
      const attempts: string[] = [];
      let saved: readonly string[] | undefined;
      const preparation = { cancelled: false, finish: jest.fn() };
      const harness = createQueueHarness({
        beginTurnPreparation: () =>
          attempts.length === 0
            ? preparation
            : { cancelled: false, finish: jest.fn() },
        settleCancelledTurn: ended,
        dispatch: ({ userMessageId }) => {
          attempts.push(userMessageId);
          return attempts.length === 1
            ? Promise.reject(held)
            : Promise.resolve();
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
          saved = ids;
        },
      });
      const { service } = harness;
      const sending = service.submit(queuedRequest(target, 'm1'), 'desktop');
      await returning.promise;
      preparation.cancelled = true;
      service.onTurnTerminal(target, 'cancelled');
      let competing: Promise<unknown> | undefined;
      if (race === 'a plugin change')
        service.updateQueuedPluginSelections(target, undefined, true);
      else if (race === 'a failed cancel')
        competing = service.cancel(target, 'entry-1');
      else {
        service.holdForWorktreeSetup(target, 'setup');
        competing = service.takeWorktreeSetupHeldSends(target, 'failed');
      }
      resume.resolve();
      await sending;
      rollback.resolve();
      if (competing)
        await expect(competing).rejects.toThrow('Competing save failed');
      if (race === 'a failed setup') service.releaseWorktreeSetupHold(target);
      service.releaseInputOwnership(target);
      await harness.flush();
      expect(attempts).toEqual(['m1']);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(saved).toEqual([]);
      expect(rowIds(harness)).toEqual([]);
      await service.submit(queuedRequest(target, 'm2'), 'desktop');
      expect(attempts).toEqual(['m1', 'm2']);
    },
  );

  it.each(['saving the message', 'checking who sent it'])(
    'does not hide a refusal while %s',
    async (stage) => {
      const preparation = { cancelled: false, finish: jest.fn() };
      const ended = jest.fn();
      const failure = new Error('Refused');
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        settleCancelledTurn: ended,
        persistRuntime: (...args) =>
          new Promise((resolve) => {
            if (args[5] === 'm1') {
              preparation.cancelled = true;
              args[7]?.beforePublish?.();
            }
            resolve();
          }),
      });
      const prompt = jest.fn((): Promise<never> => Promise.reject(failure));
      const sending = harness.service.submit(
        queuedRequest(target, 'm1'),
        'desktop',
        prompt,
        {
          beforeCommit: () => {
            if (preparation.cancelled && stage === 'checking who sent it')
              throw failure;
          },
        },
      );
      await expect(sending).rejects.toBe(failure);
      expect(prompt).toHaveBeenCalledTimes(
        stage === 'saving the message' ? 1 : 0,
      );
      expect(preparation.finish).toHaveBeenCalledTimes(1);
      expect(ended).not.toHaveBeenCalled();
      expect(harness.dispatches).toEqual([]);
      expect(rowIds(harness)).toEqual([]);
    },
  );

  it.each(['', ', even if deleting its task is undone'])(
    'tells the agent that sent it that it was stopped%s',
    async (undone) => {
      const preparation = { cancelled: false, finish: (): void => undefined };
      let deletion: { rollback: () => void } | undefined;
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        dispatch: () => {
          preparation.cancelled = true;
          return Promise.reject(new ChatScopeDeletingError());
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
      if (undone)
        mockCancelRetainedTerminalAgentInput.mockImplementationOnce(() => {
          deletion = harness.service.beginWorktreeDeletion(
            target.projectId,
            target.worktreeId,
          );
          return Promise.resolve('not_found');
        });
      await drain(harness);
      deletion?.rollback();
      await harness.flush();
      expect(rowIds(harness)).toEqual([]);
      expect(
        harness.persisted.flatMap(({ mutation }) =>
          mutation?.type === 'settle-agent-input'
            ? [mutation.request.userMessageId]
            : [],
        ),
      ).toEqual(['agent-1']);
    },
  );
});

describe('deleting a task while its queue is busy', () => {
  it.each(['delete', 'reset'])(
    'answers a withdrawal at once instead of waiting for a stuck reorder (%s)',
    withdrawDuringReorder,
  );
  async function withdrawDuringReorder(action: string): Promise<void> {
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
    for (const [index, id] of ['m1', 'm2'].entries())
      service.hydratePersistedInput(
        queuedRequest(target, id),
        id,
        'desktop',
        index,
      );
    const moving = service.move(target, 'm2', 'm1');
    await entered.promise;
    const reply = jest.fn();
    const withdrawing = service
      .withdrawQueuedUserMessage(target, 'm1')
      .then(reply);
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      if (action === 'delete')
        service
          .beginWorktreeDeletion(target.projectId, target.worktreeId)
          .commit();
      else service.resetForTests();
      service.hydratePersistedInput(
        queuedRequest(target, 'm1'),
        'm1',
        'desktop',
        1,
      );
      await new Promise<void>((resolve): void => {
        setImmediate(resolve);
      });
      expect(reply).toHaveBeenCalledWith('not_found');
      expect(rowIds(harness)).toEqual(['m1']);
      expect(harness.dispatches).toEqual([]);
    } finally {
      resume.resolve();
      await Promise.all([moving, withdrawing]);
    }
    expect(rowIds(harness)).toEqual(['m1']);
    expect(harness.dispatches).toEqual([]);
  }

  it.each(['commit', 'rollback'] as const)(
    'lets a stopped watcher message go once, on %s',
    async (action) => {
      const preparation = { cancelled: false, finish: jest.fn() };
      const release = jest.fn();
      const ended = jest.fn();
      const harness = createQueueHarness({
        beginTurnPreparation: () => preparation,
        releaseWatcherAuthority: release,
        checkWatcherIngress: () => Promise.resolve({ allowed: true as const }),
        settleCancelledTurn: ended,
        persistRuntime: async (...args) => {
          if (!args[6]) return;
          const deletion = harness.service.beginWorktreeDeletion(
            target.projectId,
            target.worktreeId,
          );
          preparation.cancelled = true;
          await Promise.resolve();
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
      await drain(harness);
      expect(release.mock.calls).toEqual([['watcher-1']]);
      expect(ended).toHaveBeenCalledTimes(action === 'commit' ? 0 : 1);
      expect(harness.dispatches).toEqual([]);
      expect(rowIds(harness)).toEqual([]);
    },
  );
});

it('counts a queued message as waiting for memory only while memory is low', async () => {
  let lowMemory = true;
  const harness = createQueueHarness({
    memoryHold: {
      isHeld: () => lowMemory,
      subscribe: () => (): undefined => undefined,
    },
  });
  await harness.service.submit(queuedRequest(target, 'typed'), 'desktop');
  await harness.flush();
  const [row = ''] = rowIds(harness);
  const holds = (chatId = target.chatId, id = row): boolean =>
    harness.service.holdsRowForMemory({ ...target, chatId }, id);
  expect(harness.dispatches).toEqual([]);
  expect([holds(), holds('other-chat'), holds(target.chatId, 'gone')]).toEqual([
    true,
    false,
    false,
  ]);
  lowMemory = false;
  expect(holds()).toBe(false);
});
