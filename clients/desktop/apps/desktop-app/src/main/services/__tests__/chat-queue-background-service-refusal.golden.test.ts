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
import {
  createQueueHarness,
  queuedRequest,
  type QueueHarness,
} from './helpers/queue-harness';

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
