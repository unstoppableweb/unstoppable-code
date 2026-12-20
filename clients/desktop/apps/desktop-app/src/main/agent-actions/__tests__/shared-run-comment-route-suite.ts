/**
 * CAN-10301 / CAN-9907 golden suite, run by conformance.test.ts: Electron main
 * sends all five core.publication.comment.* operations (runs:comments channels
 * and shared_run.comment.* agent actions) through core-daemon, with no
 * in-process comment adapter. Signed in, the daemon is the only writer: a write
 * it declines before sending is a typed, retryable failure. Signed out, writes
 * fail as unauthenticated without calling any in-process writer. A daemon main
 * cannot reach is a typed failure; a reply lost or abandoned once the call
 * reached the daemon is an uncertain send, and such a key never goes to a
 * replacement daemon.
 */
import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  PUBLICATION_COMMENT_ERROR_CODES,
  PUBLICATION_SHARE_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import {
  listRunCommentsForIpc,
  markRunCommentsSeenForIpc,
  registerRunsHandlers,
} from '../../ipc/runs';
import * as publicationRoute from '../../lib/daemon-publication-comment-route';
import * as sharedRunSync from '../../lib/shared-run-sync';
import * as telemetrySyncRoute from '../../lib/daemon-telemetry-sync-route';
import * as workspaceContextModule from '../../lib/workspace-context-service';
import * as observabilityModule from '../../observability';
import { getSharedRunAutoUpdater } from '../../services/shared-run-auto-updater';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import type { CanopyCloudAccountReadResult } from '../../lib/canopy-cloud-account-store';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import type { ElectronDaemonSession } from '../../canopy-runtime/electron-daemon-connection';
import {
  createDaemonPublicationCommentHandlers,
  listPublicationComments,
  markPublicationCommentsSeen,
  requestPublicationCommentPoll,
  sendPublicationCommentWrite,
  relayAccountOf,
  signedInAccountIdOf,
  isNotWatchedMark,
  startPublicationCommentRelay,
  unsharePublicationRun,
  unwatchPublicationComments,
  watchPublicationComments,
  type PublicationCommentRouteDeps,
  type PublicationCommentWatchDeps,
  type PublicationCommentWrite,
} from '../../lib/daemon-publication-comment-route';

const CHAT = { projectId: 'proj-a', worktreeId: 'wt-a', chatId: 'chat-a' };
const RESULT = {
  comments: { commentThreads: [], commentRevision: 1, viewerUserId: 'u1' },
};

interface Sent {
  readonly name: string;
  readonly params: unknown;
  readonly options: { metadata?: unknown; signal?: AbortSignal };
}

function harness(options: {
  account?: string;
  answer?: () => Promise<unknown>;
  /** Thrown by the session before the call reaches the daemon. */
  beforeReach?: Error;
}): {
  deps: PublicationCommentRouteDeps;
  sent: Sent[];
  /** A replacement daemon: a new connection, with none of the old receipts. */
  restart: () => void;
} {
  const sent: Sent[] = [];
  const connect = (): ElectronDaemonClient =>
    ({
      instruction: (name: string, params: unknown, opts: Sent['options']) => {
        sent.push({ name, params, options: opts });
        return options.answer ? options.answer() : Promise.resolve(RESULT);
      },
    }) as unknown as ElectronDaemonClient;
  let client = connect();
  return {
    sent,
    restart: () => {
      client = connect();
    },
    // Each call reads `options` afresh, so a test can change the daemon's
    // answer or the account between calls.
    deps: {
      signedInAccountId: () => Promise.resolve(options.account),
      onDaemon: (run) =>
        options.beforeReach === undefined
          ? run(client)
          : Promise.reject(options.beforeReach),
      landed: new Map(),
    },
  };
}

const CREATE: PublicationCommentWrite = {
  name: 'core.publication.comment.create',
  params: { ...CHAT, body: 'A note' },
};

function refusal(
  kind: CanopyOperationError['payload']['kind'],
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: kind,
    retry: { kind: 'never' },
  });
}

// The route every comment write takes: the runs:comments:create,
// runs:comments:reply and runs:comments:setStatus handlers (ipc/runs.ts) send
// core.publication.comment.create, .reply and .update through it, as the
// shared_run.comment.* agent actions do.
export function registerSharedRunCommentRouteSuite(): void {
  registerSharedRunCommentWatchRouteSuite();
  describe('CAN-10301 main sends the shared-run comment writes to core-daemon', () => {
    it('sends each write by name under the key, bound to the signed-in account', async () => {
      const { deps, sent } = harness({ account: 'acct-1' });
      const signal = new AbortController().signal;
      const writes: PublicationCommentWrite[] = [
        CREATE,
        {
          name: 'core.publication.comment.reply',
          params: { ...CHAT, threadId: 'web:t1', body: 'Agreed' },
        },
        {
          name: 'core.publication.comment.update',
          params: { ...CHAT, threadId: 'web:t1', status: 'resolved' },
        },
      ];
      for (const write of writes)
        await expect(
          sendPublicationCommentWrite(
            write,
            { idempotencyKey: `key-${write.name}`, signal },
            deps,
          ),
        ).resolves.toEqual(RESULT);
      expect(sent).toEqual(
        writes.map((write) => ({
          name: write.name,
          params: write.params,
          options: {
            metadata: {
              idempotencyKey: `key-${write.name}`,
              expectedCloudAccountId: 'acct-1',
            },
            signal,
          },
        })),
      );
    });

    it('refuses signed-out writes as unauthenticated without calling the daemon; a daemon decline is a typed, retryable failure', async () => {
      const options: Parameters<typeof harness>[0] = {};
      const signedOut = harness(options);
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'k1' },
          signedOut.deps,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unauthenticated',
          retry: {
            kind: 'after_refresh',
            resource: 'core.publication.comment.list',
          },
        },
      });
      expect(signedOut.sent).toEqual([]);
      // Nothing was sent while signed out, so signing in lets the same key go to the daemon.
      options.account = 'acct-1';
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'k1' },
          signedOut.deps,
        ),
      ).resolves.toEqual(RESULT);
      expect(signedOut.sent).toHaveLength(1);

      const declined = harness({
        account: 'acct-1',
        answer: (): Promise<unknown> =>
          Promise.reject(refusal('capability_unavailable')),
      });
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'k2' },
          declined.deps,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(declined.sent).toHaveLength(1);
    });

    it('maps unreachable, lost-after-dispatch, and daemon refusals without any local fallback', async () => {
      // A connect timeout before the call reached the daemon carries
      // `never`, but nothing was sent: the same key may send again.
      const unreachable = markUnreachable(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'Desktop daemon is unreachable.',
          retry: { kind: 'never' },
        }),
        'connect_timeout',
      );
      const down = harness({ account: 'acct-1', beforeReach: unreachable });
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'k3' },
          down.deps,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });

      // Lost once the call reached the daemon: it may have sent the write.
      const lost = harness({
        account: 'acct-1',
        answer: () =>
          Promise.reject(
            markUnreachable(
              new CanopyOperationError({
                kind: 'unavailable',
                message: 'Desktop daemon is unreachable.',
                retry: { kind: 'same_idempotency_key' },
              }),
              'connection_lost',
            ),
          ),
      });
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'k4' },
          lost.deps,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
          retry: { kind: 'never' },
        },
      });

      // The daemon's own refusal passes through as it is.
      const refused = harness({
        account: 'acct-1',
        answer: () => Promise.reject(refusal('not_found')),
      });
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'k5' },
          refused.deps,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    });

    it('never sends a key that may have landed to a replacement daemon', async () => {
      const options: Parameters<typeof harness>[0] = { account: 'acct-1' };
      const run = harness(options);
      const send = (key: string): Promise<unknown> =>
        sendPublicationCommentWrite(CREATE, { idempotencyKey: key }, run.deps);
      // Landed on one daemon: the same connection replays from its receipt.
      await expect(send('landed')).resolves.toEqual(RESULT);
      await expect(send('landed')).resolves.toEqual(RESULT);
      expect(run.sent).toHaveLength(2);
      // Lost once it reached the daemon: it may have landed too.
      options.answer = (): Promise<unknown> =>
        Promise.reject(
          markUnreachable(refusal('unavailable'), 'connection_lost'),
        );
      await expect(send('lost')).rejects.toMatchObject({
        payload: { code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN },
      });
      // Any other answer after dispatch, a lease's not_found included, may
      // follow a committed write.
      options.answer = (): Promise<unknown> =>
        Promise.reject(refusal('not_found'));
      await expect(send('fenced')).rejects.toMatchObject({
        payload: { kind: 'not_found' },
      });
      // Refused before sending (a custody refusal the daemon marks not
      // sent): nothing landed.
      options.answer = (): Promise<unknown> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'The cloud account is unavailable. Try again.',
            retry: { kind: 'same_idempotency_key' },
            details: { sent: false },
          }),
        );
      await expect(send('refused')).rejects.toMatchObject({
        payload: { retry: { kind: 'same_idempotency_key' } },
      });

      // A replacement daemon has none of those receipts.
      run.restart();
      delete options.answer;
      run.sent.length = 0;
      for (const key of ['landed', 'lost', 'fenced', 'landed', 'lost'])
        await expect(send(key)).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
            retry: { kind: 'never' },
          },
        });
      expect(run.sent).toEqual([]);
      // A key refused before sending may send again.
      await expect(send('refused')).resolves.toEqual(RESULT);
      expect(run.sent).toHaveLength(1);
      // Signed out, a key only the daemon holds a receipt for still reports uncertain.
      delete options.account;
      await expect(send('landed')).rejects.toMatchObject({
        payload: { code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN },
      });
    });

    it('refuses a write when the account cannot be read', async () => {
      const read = (value: unknown): CanopyCloudAccountReadResult =>
        value as CanopyCloudAccountReadResult;
      expect(
        signedInAccountIdOf(
          read({ status: 'ok', entry: { account: { id: 'acct-1' } } }),
        ),
      ).toBe('acct-1');
      expect(signedInAccountIdOf(read({ status: 'ok', entry: null }))).toBe(
        undefined,
      );
      for (const status of ['unavailable', 'error']) {
        let thrown: unknown;
        try {
          signedInAccountIdOf(read({ status, error: new Error('locked') }));
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toMatchObject({
          payload: {
            kind: 'unavailable',
            retry: { kind: 'same_idempotency_key' },
          },
        });
      }
      const run = harness({ account: 'acct-1' });
      const deps: PublicationCommentRouteDeps = {
        ...run.deps,
        signedInAccountId: (): Promise<string | undefined> =>
          Promise.resolve().then((): string | undefined =>
            signedInAccountIdOf(read({ status: 'error', error: new Error() })),
          ),
      };
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'unreadable' },
          deps,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(run.sent).toEqual([]);
    });

    it('refreshes a credential stored without an account id to route writes to core-daemon, or refuses retryably under the same key', async () => {
      const read = (value: unknown): CanopyCloudAccountReadResult =>
        value as CanopyCloudAccountReadResult;
      const idless = {
        status: 'ok',
        entry: { apiKey: 'key-1', capabilities: [] },
      };
      let stored: unknown = idless;
      const run = harness({ account: 'acct-1' });
      const refreshedDeps: PublicationCommentRouteDeps = {
        ...run.deps,
        signedInAccountId: relayAccountOf(
          () => Promise.resolve(read(stored)),
          () => {
            stored = {
              status: 'ok',
              entry: { ...idless.entry, account: { id: 'acct-refreshed' } },
            };
            return Promise.resolve();
          },
          { kind: 'same_idempotency_key' },
        ),
      };
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'keyless-refreshed' },
          refreshedDeps,
        ),
      ).resolves.toEqual(RESULT);
      expect(run.sent).toHaveLength(1);
      expect(run.sent[0]?.options.metadata).toEqual({
        idempotencyKey: 'keyless-refreshed',
        expectedCloudAccountId: 'acct-refreshed',
      });

      const stuckRun = harness({ account: 'acct-1' });
      const stuckDeps: PublicationCommentRouteDeps = {
        ...stuckRun.deps,
        signedInAccountId: relayAccountOf(
          () => Promise.resolve(read(idless)),
          () => Promise.reject(new Error('offline')),
          { kind: 'same_idempotency_key' },
        ),
      };
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'keyless-stuck' },
          stuckDeps,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(stuckRun.sent).toEqual([]);
    });

    it('preserves commentSendUncertain (retry never) when legacy credential refresh fails for a previously dispatched key', async () => {
      const read = (value: unknown): CanopyCloudAccountReadResult =>
        value as CanopyCloudAccountReadResult;
      const idless = {
        status: 'ok',
        entry: { apiKey: 'key-1', capabilities: [] },
      };
      const run = harness({ account: 'acct-1' });
      // First dispatch succeeds and records the daemon receipt for this key.
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'dispatched-then-refresh-fails' },
          run.deps,
        ),
      ).resolves.toEqual(RESULT);
      expect(run.sent).toHaveLength(1);

      // A later retry hits a failing legacy credential refresh, which would
      // normally throw `unavailable` with `same_idempotency_key`. Because the
      // key already has a daemon receipt, it must report SEND_UNCERTAIN with
      // retry `never` instead.
      const failingRefreshDeps: PublicationCommentRouteDeps = {
        ...run.deps,
        signedInAccountId: relayAccountOf(
          () => Promise.resolve(read(idless)),
          () => Promise.reject(new Error('offline')),
          { kind: 'same_idempotency_key' },
        ),
      };
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'dispatched-then-refresh-fails' },
          failingRefreshDeps,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
          retry: { kind: 'never' },
        },
      });
      expect(run.sent).toHaveLength(1);

      // Same invariant when a concurrent call dispatches to the daemon while
      // this call is awaiting a failing legacy credential refresh.
      let releaseRefresh = (): void => undefined;
      const slowRefresh = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      const concurrentRefreshDeps: PublicationCommentRouteDeps = {
        ...run.deps,
        signedInAccountId: relayAccountOf(
          () => Promise.resolve(read(idless)),
          () => slowRefresh.then(() => Promise.reject(new Error('offline'))),
          { kind: 'same_idempotency_key' },
        ),
      };
      const first = sendPublicationCommentWrite(
        CREATE,
        { idempotencyKey: 'concurrent-dispatch-then-refresh-fails' },
        concurrentRefreshDeps,
      );
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'concurrent-dispatch-then-refresh-fails' },
          run.deps,
        ),
      ).resolves.toEqual(RESULT);
      releaseRefresh();
      await expect(first).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
          retry: { kind: 'never' },
        },
      });
      expect(run.sent).toHaveLength(2);
    });

    it('authorizes IPC senders synchronously via resolveCaller before dispatching comment writes', async () => {
      const handlers = new Map<
        string,
        (event: unknown, ...args: unknown[]) => Promise<unknown>
      >();
      const handleSpy = jest
        .spyOn(ipcMain, 'handle')
        .mockImplementation((channel, listener) => {
          handlers.set(
            channel,
            listener as unknown as (
              event: unknown,
              ...args: unknown[]
            ) => Promise<unknown>,
          );
        });
      const resolveCaller = jest.fn(() => {
        throw new Error('unauthorized sender');
      });
      try {
        registerRunsHandlers(
          {
            query: jest.fn(),
            instruction: jest.fn(),
          } as never,
          resolveCaller as never,
        );
        const event = { sender: { id: 42 } };
        const createHandler = handlers.get(IPC_CHANNELS.runsCommentsCreate);
        const replyHandler = handlers.get(IPC_CHANNELS.runsCommentsReply);
        const setStatusHandler = handlers.get(
          IPC_CHANNELS.runsCommentsSetStatus,
        );
        expect(createHandler).toBeDefined();
        expect(replyHandler).toBeDefined();
        expect(setStatusHandler).toBeDefined();
        await expect(
          createHandler?.(event, { ...CHAT, body: 'Hello' }),
        ).rejects.toThrow('unauthorized sender');
        await expect(
          replyHandler?.(event, { ...CHAT, threadId: 'web:t1', body: 'Reply' }),
        ).rejects.toThrow('unauthorized sender');
        await expect(
          setStatusHandler?.(event, {
            ...CHAT,
            threadId: 'web:t1',
            status: 'resolved',
          }),
        ).rejects.toThrow('unauthorized sender');
        expect(resolveCaller).toHaveBeenCalledTimes(3);
        expect(resolveCaller).toHaveBeenNthCalledWith(1, event);
        expect(resolveCaller).toHaveBeenNthCalledWith(2, event);
        expect(resolveCaller).toHaveBeenNthCalledWith(3, event);
      } finally {
        handleSpy.mockRestore();
      }
    });

    it('reserves a key at dispatch, so a concurrent same-key call never reaches a replacement daemon (CAN-10351)', async () => {
      let land: ((value: unknown) => void) | undefined;
      const run = harness({
        account: 'acct-1',
        answer: () =>
          new Promise((resolve) => {
            land = resolve;
          }),
      });
      const first = sendPublicationCommentWrite(
        CREATE,
        { idempotencyKey: 'raced' },
        run.deps,
      );
      for (let i = 0; i < 10 && run.sent.length === 0; i += 1)
        await Promise.resolve();
      expect(run.sent).toHaveLength(1);
      run.restart();
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'raced' },
          run.deps,
        ),
      ).rejects.toMatchObject({
        payload: {
          code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
          retry: { kind: 'never' },
        },
      });
      expect(run.sent).toHaveLength(1);
      land?.(RESULT);
      await expect(first).resolves.toEqual(RESULT);
    });

    it('frees a key the daemon marks not sent, so it may go to a replacement daemon (CAN-10351)', async () => {
      const expired = new CanopyOperationError({
        kind: 'unauthenticated',
        message: 'The cloud account session has expired.',
        retry: {
          kind: 'after_refresh',
          resource: 'core.publication.comment.list',
        },
        details: { sent: false },
      });
      let answer: () => Promise<unknown> = () => Promise.reject(expired);
      const run = harness({ account: 'acct-1', answer: () => answer() });
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'expired' },
          run.deps,
        ),
      ).rejects.toBe(expired);
      run.restart();
      answer = (): Promise<unknown> => Promise.resolve(RESULT);
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'expired' },
          run.deps,
        ),
      ).resolves.toEqual(RESULT);
      expect(run.sent).toHaveLength(2);
    });

    it("keeps a landed key pinned when its replay's re-read fails, whatever retry it offers (review 8)", async () => {
      const options: Parameters<typeof harness>[0] = { account: 'acct-1' };
      const run = harness(options);
      const send = (): Promise<unknown> =>
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'landed-then-reread' },
          run.deps,
        );
      await expect(send()).resolves.toEqual(RESULT);
      // The daemon replays the landed key from a re-read that fails: retryable
      // under the key, never marked not sent.
      options.answer = (): Promise<unknown> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'The shared run could not be read.',
            retry: { kind: 'same_idempotency_key' },
          }),
        );
      await expect(send()).rejects.toMatchObject({
        payload: { retry: { kind: 'same_idempotency_key' } },
      });
      // A replay the daemon marks not sent keeps the earlier send's pin too.
      options.answer = (): Promise<unknown> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'The cloud account is unavailable. Try again.',
            retry: { kind: 'same_idempotency_key' },
            details: { sent: false },
          }),
        );
      await expect(send()).rejects.toMatchObject({
        payload: { details: { sent: false } },
      });
      run.restart();
      delete options.answer;
      run.sent.length = 0;
      await expect(send()).rejects.toMatchObject({
        payload: {
          code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
          retry: { kind: 'never' },
        },
      });
      expect(run.sent).toEqual([]);
      // With no pin in main (main restarted while the daemon kept its
      // receipt), an unmarked replay failure still pins the key.
      const replay = (): Promise<unknown> =>
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'daemon-receipt-only' },
          run.deps,
        );
      options.answer = (): Promise<unknown> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'The shared run could not be read.',
            retry: { kind: 'same_idempotency_key' },
          }),
        );
      await expect(replay()).rejects.toMatchObject({
        payload: { retry: { kind: 'same_idempotency_key' } },
      });
      run.restart();
      delete options.answer;
      run.sent.length = 0;
      await expect(replay()).rejects.toMatchObject({
        payload: { code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN },
      });
      expect(run.sent).toEqual([]);
    });

    it("keeps a same-key call's daemon pin when a signed-out call reads the account meanwhile (review 9)", async () => {
      let land: ((value: unknown) => void) | undefined;
      const run = harness({
        account: 'acct-1',
        answer: () =>
          new Promise((resolve) => {
            land = resolve;
          }),
      });
      // Call A reads the account while call B dispatches to the daemon.
      let signOut = (): void => undefined;
      const accountRead = new Promise<void>((resolve) => {
        signOut = resolve;
      });
      const signedOut: PublicationCommentRouteDeps = {
        ...run.deps,
        signedInAccountId: () => accountRead.then(() => undefined),
      };
      const first = sendPublicationCommentWrite(
        CREATE,
        { idempotencyKey: 'overlap' },
        signedOut,
      ).catch((error: unknown) => error);
      const second = sendPublicationCommentWrite(
        CREATE,
        { idempotencyKey: 'overlap' },
        run.deps,
      );
      for (let i = 0; i < 10 && run.sent.length === 0; i += 1)
        await Promise.resolve();
      expect(run.sent).toHaveLength(1);
      signOut();
      await first;
      // B's pin holds: a replacement daemon is never sent the key.
      run.restart();
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'overlap' },
          run.deps,
        ),
      ).rejects.toMatchObject({
        payload: { code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN },
      });
      expect(run.sent).toHaveLength(1);
      land?.(RESULT);
      await expect(second).resolves.toEqual(RESULT);
    });

    it('frees a key once every overlapping attempt is proven unsent, in either order (review 9)', async () => {
      const unsent = (): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The cloud account is unavailable. Try again.',
          retry: { kind: 'same_idempotency_key' },
          details: { sent: false },
        });
      for (const order of [
        [0, 1],
        [1, 0],
      ] as const) {
        const refuse: Array<() => void> = [];
        const options: Parameters<typeof harness>[0] = {
          account: 'acct-1',
          answer: () =>
            new Promise((_resolve, reject) => {
              refuse.push(() => {
                reject(unsent());
              });
            }),
        };
        const run = harness(options);
        const send = (): Promise<unknown> =>
          sendPublicationCommentWrite(
            CREATE,
            { idempotencyKey: 'both-unsent' },
            run.deps,
          );
        const calls = [
          send().catch(() => undefined),
          send().catch(() => undefined),
        ];
        for (let i = 0; i < 20 && refuse.length < 2; i += 1)
          await Promise.resolve();
        expect(refuse).toHaveLength(2);
        refuse[order[0]]?.();
        await calls[order[0]];
        refuse[order[1]]?.();
        await calls[order[1]];
        // Nothing was sent, so a replacement daemon is sent the key once.
        run.restart();
        delete options.answer;
        run.sent.length = 0;
        await expect(send()).resolves.toEqual(RESULT);
        expect(run.sent).toHaveLength(1);
      }
    });

    it('treats a Stop after dispatch as a send that may have landed', async () => {
      const options: Parameters<typeof harness>[0] = { account: 'acct-1' };
      const run = harness(options);
      const stop = new AbortController();
      // The client drops the reply on Stop; the daemon may still send.
      options.answer = (): Promise<unknown> => {
        stop.abort();
        return Promise.reject(refusal('cancelled'));
      };
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'stopped', signal: stop.signal },
          run.deps,
        ),
      ).rejects.toMatchObject({
        payload: { code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN },
      });
      run.restart();
      delete options.answer;
      run.sent.length = 0;
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'stopped' },
          run.deps,
        ),
      ).rejects.toMatchObject({
        payload: {
          code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
          retry: { kind: 'never' },
        },
      });
      expect(run.sent).toEqual([]);
    });

    it('sends nothing for a Stop before dispatch, so the key may send later', async () => {
      const run = harness({ account: 'acct-1' });
      const stop = new AbortController();
      stop.abort();
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'early', signal: stop.signal },
          run.deps,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      expect(run.sent).toEqual([]);
      run.restart();
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'early' },
          run.deps,
        ),
      ).resolves.toEqual(RESULT);
      expect(run.sent).toHaveLength(1);
    });
  });
}

interface Call {
  readonly kind: 'query' | 'instruction';
  readonly name: string;
  readonly params: unknown;
  readonly options: unknown;
  readonly keyed: boolean;
}

function watchHarness(options: { account?: string | Error; fail?: Error }): {
  deps: PublicationCommentWatchDeps;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    deps: {
      signedInAccountId: () =>
        options.account instanceof Error
          ? Promise.reject(options.account)
          : Promise.resolve(options.account),
      onDaemon: (keyed, run) => {
        if (options.fail) return Promise.reject(options.fail);
        const record =
          (kind: Call['kind']) =>
          (name: string, params: unknown, opts: unknown): Promise<unknown> => {
            calls.push({ kind, name, params, options: opts, keyed });
            return Promise.resolve(
              name === 'core.publication.comment.list'
                ? { comments: null, lastSeenCommentRevision: 4 }
                : name === 'core.publication.run.unshare'
                  ? { unshared: true }
                  : { watched: true },
            );
          };
        return run({
          query: record('query'),
          instruction: record('instruction'),
        } as unknown as ElectronDaemonClient);
      },
    },
  };
}

/** A daemon session whose lease the test drives, with a scripted stream. */
/** A hosted run id: the Cloud's shared runs are keyed by UUID. */
const RUN_UUID = '0f8e2c4a-1b3d-4e5f-8a7b-9c0d1e2f3a4b';

function relaySession(
  options: {
    failOpens?: number;
    clientThrows?: number;
    holdOpens?: number;
  } = {},
): {
  session: ElectronDaemonSession<ElectronDaemonClient>;
  opened: string[];
  /** Handles closed so far. */
  closes: () => number;
  /** Lets the held opens resolve. */
  release: () => void;
  /** Each open's expectedCloudAccountId, when it named one. */
  accounts: Array<string | undefined>;
  push: (item: unknown) => void;
  /** Ends the open stream, as a daemon that closes it does. */
  end: () => void;
  reconnect: () => void;
  close: () => void;
} {
  let failOpens = options.failOpens ?? 0;
  let clientThrows = options.clientThrows ?? 0;
  let holdOpens = options.holdOpens ?? 0;
  let closes = 0;
  const held: Array<() => void> = [];
  const accounts: Array<string | undefined> = [];
  let finish: (() => void) | null = null;
  const opened: string[] = [];
  const controller = new AbortController();
  let issue: ((lease: unknown, client: ElectronDaemonClient) => void) | null =
    null;
  let deliver: ((item: unknown) => void) | null = null;
  const client = {
    openStream: (
      name: string,
      ...call: [unknown, { metadata?: { expectedCloudAccountId?: string } }]
    ) => {
      opened.push(name);
      accounts.push(call[1].metadata?.expectedCloudAccountId);
      if (failOpens > 0) {
        failOpens -= 1;
        return Promise.reject(new Error('stream refused'));
      }
      const queue: unknown[] = [];
      let wake: (() => void) | null = null;
      let ended = false;
      deliver = (item): void => {
        queue.push(item);
        wake?.();
      };
      finish = (): void => {
        ended = true;
        wake?.();
      };
      const handle = {
        close: (): void => {
          closes += 1;
          ended = true;
          wake?.();
        },
        frames: (async function* (): AsyncGenerator<{
          kind: 'item';
          item: unknown;
        }> {
          for (;;) {
            if (queue.length === 0 && !ended)
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            if (queue.length === 0) return;
            yield { kind: 'item', item: queue.shift() };
          }
        })(),
      };
      if (holdOpens > 0) {
        holdOpens -= 1;
        return new Promise((resolve) => {
          held.push(() => resolve(handle));
        });
      }
      return Promise.resolve(handle);
    },
  } as unknown as ElectronDaemonClient;
  return {
    opened,
    closes: () => closes,
    release: () => {
      for (const resolve of held.splice(0)) resolve();
    },
    accounts,
    push: (item) => deliver?.(item),
    end: () => finish?.(),
    reconnect: () => issue?.({}, client),
    close: () => controller.abort(),
    session: {
      signal: controller.signal,
      // A cached session whose lease is reconnecting throws here.
      get client(): ElectronDaemonClient {
        if (clientThrows > 0) {
          clientThrows -= 1;
          throw new Error('reconnecting');
        }
        return client;
      },
      lease: {
        register: (
          _key: string,
          next: (lease: unknown, client: ElectronDaemonClient) => void,
        ) => {
          issue = next;
          return () => {
            issue = null;
          };
        },
      },
      close: () => Promise.resolve(),
    } as unknown as ElectronDaemonSession<ElectronDaemonClient>,
  };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1)
    await new Promise((resolve) => setImmediate(resolve));
};

// CAN-10301 (A2): core-daemon is the comments registry's single writer. Main
// forwards list and markSeen (runs:comments:list, runs:comments:markSeen),
// watches on share and unwatches on unshare, asks for a poll on focus, and
// relays the daemon's events to its windows as runs:comments:updated.
function registerSharedRunCommentWatchRouteSuite(): void {
  describe('CAN-10301 A2 main reads and watches shared-run comments through core-daemon', () => {
    it('lists bound to the signed-in account, and refuses when the account cannot be read', async () => {
      const signal = new AbortController().signal;
      const signedIn = watchHarness({ account: 'acct-1' });
      await expect(
        listPublicationComments(CHAT, { signal }, signedIn.deps),
      ).resolves.toEqual({ comments: null, lastSeenCommentRevision: 4 });
      expect(signedIn.calls).toEqual([
        {
          kind: 'query',
          name: 'core.publication.comment.list',
          params: CHAT,
          options: { metadata: { expectedCloudAccountId: 'acct-1' }, signal },
          keyed: false,
        },
      ]);
      const signedOut = watchHarness({});
      await listPublicationComments(CHAT, {}, signedOut.deps);
      expect(signedOut.calls[0]?.options).toEqual({});
      const unreadable = watchHarness({ account: new Error('locked') });
      await expect(
        listPublicationComments(CHAT, {}, unreadable.deps),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(unreadable.calls).toEqual([]);
    });

    it('never reads a key stored without an account id as signed out: one refresh binds it, or a retryable refusal (review 7)', async () => {
      const read = (value: unknown): CanopyCloudAccountReadResult =>
        value as CanopyCloudAccountReadResult;
      const idless = {
        status: 'ok',
        entry: { apiKey: 'key-1', capabilities: [] },
      };
      let stored: unknown = idless;
      let refreshes = 0;
      const account = relayAccountOf(
        () => Promise.resolve(read(stored)),
        () => {
          refreshes += 1;
          stored = {
            status: 'ok',
            entry: { ...idless.entry, account: { id: 'acct-1' } },
          };
          return Promise.resolve();
        },
      );
      await expect(account()).resolves.toBe('acct-1');
      expect(refreshes).toBe(1);
      // A refresh that leaves it without an id refuses, retryably.
      const stuck = relayAccountOf(
        () => Promise.resolve(read(idless)),
        () => Promise.reject(new Error('offline')),
      );
      await expect(stuck()).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      // Signed out stays signed out, with no refresh.
      let outRefreshes = 0;
      const signedOut = relayAccountOf(
        () => Promise.resolve(read({ status: 'ok', entry: null })),
        () => {
          outRefreshes += 1;
          return Promise.resolve();
        },
      );
      await expect(signedOut()).resolves.toBeUndefined();
      expect(outRefreshes).toBe(0);
      // The list refuses rather than answering no comments.
      const { deps, calls } = watchHarness({});
      await expect(
        listPublicationComments(
          CHAT,
          {},
          { ...deps, signedInAccountId: stuck },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(calls).toEqual([]);
    });

    it("carries the caller's deadline with a list, so the daemon ends its hosted read then (review 7)", async () => {
      const deadlineAt = new Date(Date.now() + 5_000).toISOString();
      const { deps, calls } = watchHarness({ account: 'acct-1' });
      await listPublicationComments(CHAT, { deadlineAt }, deps);
      expect(calls[0]?.options).toEqual({
        metadata: { expectedCloudAccountId: 'acct-1', deadlineAt },
      });
      const signedOut = watchHarness({});
      await listPublicationComments(CHAT, { deadlineAt }, signedOut.deps);
      expect(signedOut.calls[0]?.options).toEqual({ metadata: { deadlineAt } });
    });

    it('drops a frame read for the account before, once a switch aborted its stream (review 8)', async () => {
      const first = relaySession();
      const change: { listener: (() => void) | null } = { listener: null };
      let account = 'acct-1';
      const emitted: unknown[] = [];
      const stop = startPublicationCommentRelay(
        (item) => {
          emitted.push(item);
          // The first frame's emit is where the switch lands; the second
          // frame is already queued for the old stream.
          if (account === 'acct-1') {
            account = 'acct-2';
            change.listener?.();
          }
        },
        {
          session: () => Promise.resolve(first.session),
          account: () => Promise.resolve(account),
          onAccountChange: (listener) => {
            change.listener = listener;
            return (): void => {
              change.listener = null;
            };
          },
          retryMs: 1,
        },
      );
      for (let i = 0; i < 50 && first.opened.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      first.push('a-1');
      first.push('a-2');
      for (let i = 0; i < 50 && first.opened.length < 2; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      await settle();
      expect(emitted).toEqual(['a-1']);
      expect(first.accounts).toEqual(['acct-1', 'acct-2']);
      stop();
    });

    it("sends at most one early poll a minute, however often focus and the comments window ask, and none for an agent's read (A3)", async () => {
      let at = 1_000;
      const { deps, calls } = watchHarness({ account: 'acct-1' });
      const clocked = { ...deps, now: (): number => at };
      const polls = (): number =>
        calls.filter((call) => call.name === 'core.publication.comment.poll')
          .length;
      const signal = new AbortController().signal;
      // The dispatcher's list, served by the daemon route handler as in production.
      const handlers = createDaemonPublicationCommentHandlers({
        list: (chat, request) =>
          listPublicationComments(chat, request, clocked),
        markSeen: markPublicationCommentsSeen,
        write: sendPublicationCommentWrite,
      });
      const dispatcher = {
        query: async (_name: string, params: unknown): Promise<unknown> =>
          await handlers.queries['core.publication.comment.list'](
            params as never,
            { signal, metadata: {}, caller: { principalId: 'p' } } as never,
          ),
      };
      const windowList = (): Promise<unknown> =>
        listRunCommentsForIpc(
          dispatcher as never,
          { principalId: 'p' } as never,
          CHAT,
          () => requestPublicationCommentPoll(clocked),
        );
      // Focus, then the comments window listing three times, inside a minute.
      await requestPublicationCommentPoll(clocked);
      for (const step of [10_000, 20_000, 59_000]) {
        at = 1_000 + step;
        await windowList();
      }
      await requestPublicationCommentPoll(clocked);
      expect(polls()).toBe(1);
      // A minute after the first, the next ask goes out.
      at = 1_000 + 60_000;
      await windowList();
      expect(polls()).toBe(2);
      // An agent's read (shared_run.comment.list) lists through the
      // dispatcher alone, so it asks for no poll, even a minute later.
      at = 1_000 + 180_000;
      await dispatcher.query('core.publication.comment.list', CHAT);
      expect(polls()).toBe(2);
      // Each list still reached the daemon.
      expect(
        calls.filter((call) => call.name === 'core.publication.comment.list'),
      ).toHaveLength(5);
    });

    it("reads only the daemon's own not-watched answer as nothing seen, so any other not_found reaches the renderer (review 5)", async () => {
      const refusal = (notWatched: boolean): CanopyOperationError =>
        new CanopyOperationError({
          kind: 'not_found',
          message: 'not found',
          retry: { kind: 'never' },
          ...(notWatched
            ? { code: PUBLICATION_SHARE_ERROR_CODES.NOT_FOUND }
            : {}),
        });
      const mark = (error: CanopyOperationError): Promise<unknown> =>
        markRunCommentsSeenForIpc(
          { instruction: () => Promise.reject(error) } as never,
          { principalId: 'p' } as never,
          { ...CHAT, commentRevision: 3 },
        );
      const notWatched = refusal(true);
      expect(isNotWatchedMark(notWatched)).toBe(true);
      await expect(mark(notWatched)).resolves.toEqual({
        lastSeenCommentRevision: 0,
        unreadCommentCount: 0,
      });
      // An expired lease's bare not_found is an error, not "unwatched".
      const bare = refusal(false);
      expect(isNotWatchedMark(bare)).toBe(false);
      await expect(mark(bare)).rejects.toBe(bare);
      // The run the user saw goes along, so a re-shared chat's new run keeps
      // its marker.
      let sent: unknown;
      await markRunCommentsSeenForIpc(
        {
          instruction: (_name: string, params: unknown) => {
            sent = params;
            return Promise.resolve({ seenRevision: 3, unreadCount: 0 });
          },
        } as never,
        { principalId: 'p' } as never,
        { ...CHAT, commentRevision: 3, externalId: RUN_UUID },
      );
      expect(sent).toMatchObject({ throughRevision: 3, externalId: RUN_UUID });
      // Anything but a hosted run id is refused at the boundary (review 8).
      sent = undefined;
      await expect(
        markRunCommentsSeenForIpc(
          {
            instruction: (_name: string, params: unknown) => {
              sent = params;
              return Promise.resolve({ seenRevision: 3, unreadCount: 0 });
            },
          } as never,
          { principalId: 'p' } as never,
          { ...CHAT, commentRevision: 3, externalId: 'run-1' },
        ),
      ).rejects.toThrow('Invalid externalId');
      expect(sent).toBeUndefined();
    });

    it('reports a watch or unwatch the daemon did not take (review 5)', async () => {
      const failures: string[] = [];
      const { deps } = watchHarness({ fail: new Error('daemon down') });
      const reporting = {
        ...deps,
        reportWatchFailure: (operation: string): void => {
          failures.push(operation);
        },
      };
      await expect(
        watchPublicationComments({ ...CHAT, externalId: 'run-1' }, reporting),
      ).resolves.toBe(false);
      await expect(unwatchPublicationComments(CHAT, reporting)).resolves.toBe(
        false,
      );
      expect(failures).toEqual([
        'core.publication.comment.watch',
        'core.publication.comment.unwatch',
      ]);
    });

    it('unshares a run on core-daemon as the signed-in account, and sends nothing signed out (CAN-9910)', async () => {
      const { deps, calls } = watchHarness({ account: 'acct-1' });
      await expect(unsharePublicationRun(CHAT, deps)).resolves.toEqual({
        unshared: true,
      });
      expect(calls).toEqual([
        {
          kind: 'instruction',
          name: 'core.publication.run.unshare',
          params: CHAT,
          options: { metadata: { expectedCloudAccountId: 'acct-1' } },
          keyed: false,
        },
      ]);
      // Signed out: a typed refusal the renderer presents as sign in again,
      // and no daemon call.
      const signedOut = watchHarness({});
      const outcome = await unsharePublicationRun(CHAT, signedOut.deps).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(outcome).toMatchObject({ payload: { kind: 'unauthenticated' } });
      expect(readErrorClassification(outcome)).toMatchObject({
        code: 'external.sign_in_required',
      });
      expect(signedOut.calls).toEqual([]);
      // An unreadable account is never read as signed out.
      const unreadable = watchHarness({ account: new Error('locked') });
      await expect(
        unsharePublicationRun(CHAT, unreadable.deps),
      ).rejects.toThrow('locked');
      expect(unreadable.calls).toEqual([]);
      // A daemon main cannot reach fails the unshare: there is no in-process
      // delete to fall back to.
      const down = watchHarness({
        account: 'acct-1',
        fail: markUnreachable(new Error('down'), 'connection_lost'),
      });
      await expect(unsharePublicationRun(CHAT, down.deps)).rejects.toThrow(
        'down',
      );
    });

    it('sends no unshare after the account changed while the session was acquired, and never retries one that may have landed (CAN-9910)', async () => {
      const accounts = ['acct-1', 'acct-2'];
      const sent: string[] = [];
      const switched: PublicationCommentWatchDeps = {
        signedInAccountId: () => Promise.resolve(accounts.shift()),
        onDaemon: (_keyed, run) =>
          run({
            instruction: (name: string) => {
              sent.push(name);
              return Promise.resolve({ unshared: true });
            },
          } as unknown as ElectronDaemonClient),
      };
      await expect(unsharePublicationRun(CHAT, switched)).rejects.toMatchObject(
        { payload: { kind: 'unauthenticated', retry: { kind: 'never' } } },
      );
      expect(sent).toEqual([]);
      // The connection is lost once the call reached the daemon: the delete
      // may have landed, and a re-share reuses the run key.
      const lost: PublicationCommentWatchDeps = {
        signedInAccountId: () => Promise.resolve('acct-1'),
        onDaemon: (_keyed, run) =>
          run({
            instruction: () =>
              Promise.reject(
                markUnreachable(
                  new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'lost',
                    retry: { kind: 'same_request' },
                  }),
                  'connection_lost',
                ),
              ),
          } as unknown as ElectronDaemonClient),
      };
      const uncertain = await unsharePublicationRun(CHAT, lost).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(uncertain).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      // Not the outage code, whose copy says try again: a retry after a
      // re-share could delete the newer run. It keeps its reload message.
      expect(readErrorClassification(uncertain)).toBeUndefined();
      // Unreachable before dispatch: nothing was sent, so it may be retried.
      const before: PublicationCommentWatchDeps = {
        signedInAccountId: () => Promise.resolve('acct-1'),
        onDaemon: () =>
          Promise.reject(
            markUnreachable(
              new CanopyOperationError({
                kind: 'unavailable',
                message: 'down',
                retry: { kind: 'same_request' },
              }),
              'connection_lost',
            ),
          ),
      };
      const retryable = await unsharePublicationRun(CHAT, before).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(retryable).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(readErrorClassification(retryable)).toMatchObject({
        code: 'external.service_unavailable',
      });
    });

    it('answers runs:unshare from core-daemon after cancelling a pending re-share, never with an in-process delete (CAN-9910)', async () => {
      const handlers = new Map<
        string,
        (event: unknown, ...args: unknown[]) => Promise<unknown>
      >();
      const handleSpy = jest
        .spyOn(ipcMain, 'handle')
        .mockImplementation((channel, listener) => {
          handlers.set(
            channel,
            listener as unknown as (
              event: unknown,
              ...args: unknown[]
            ) => Promise<unknown>,
          );
        });
      const order: string[] = [];
      const cancelSpy = jest
        .spyOn(getSharedRunAutoUpdater(), 'cancelPending')
        .mockImplementation(() => {
          order.push('cancelPending');
        });
      const unshareSpy = jest
        .spyOn(publicationRoute, 'unsharePublicationRun')
        .mockImplementation(() => {
          order.push('daemon');
          return Promise.resolve({ unshared: false });
        });
      const inProcessSpy = jest.spyOn(sharedRunSync, 'unshareRun');
      try {
        registerRunsHandlers(
          { query: jest.fn(), instruction: jest.fn() } as never,
          jest.fn() as never,
        );
        const unshareHandler = handlers.get(IPC_CHANNELS.runsUnshare);
        expect(unshareHandler).toBeDefined();
        await expect(unshareHandler?.({}, CHAT)).resolves.toEqual({
          unshared: false,
        });
        expect(order).toEqual(['cancelPending', 'daemon']);
        expect(cancelSpy).toHaveBeenCalledWith(
          CHAT.projectId,
          CHAT.worktreeId,
          CHAT.chatId,
        );
        expect(unshareSpy).toHaveBeenCalledWith(CHAT);
        // A daemon refusal reaches the renderer as the IPC rejection the
        // wrapper serializes, with its operation status.
        unshareSpy.mockRejectedValueOnce(refusal('unavailable'));
        const rejected = await unshareHandler?.({}, CHAT).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(rejected).toBeInstanceOf(Error);
        expect(JSON.parse((rejected as Error).message)).toMatchObject({
          operationFailure: { status: 'unavailable' },
        });
        // A malformed id is refused before anything is cancelled or sent.
        order.length = 0;
        await expect(
          unshareHandler?.({}, { ...CHAT, chatId: '../x' }),
        ).rejects.toThrow();
        expect(order).toEqual([]);
        expect(inProcessSpy).not.toHaveBeenCalled();
      } finally {
        handleSpy.mockRestore();
        cancelSpy.mockRestore();
        unshareSpy.mockRestore();
        inProcessSpy.mockRestore();
      }
    });

    it('answers runs:share-eligibility from core-daemon after flushing the audit log, never with the in-process probe (CAN-9910)', async () => {
      const handlers = new Map<
        string,
        (event: unknown, ...args: unknown[]) => Promise<unknown>
      >();
      const handleSpy = jest
        .spyOn(ipcMain, 'handle')
        .mockImplementation((channel, listener) => {
          handlers.set(
            channel,
            listener as unknown as (
              event: unknown,
              ...args: unknown[]
            ) => Promise<unknown>,
          );
        });
      const order: string[] = [];
      let flushResult: () => Promise<void> = () => Promise.resolve();
      const observabilitySpy = jest
        .spyOn(observabilityModule, 'getObservabilityService')
        .mockReturnValue({
          flush: () => {
            order.push('flush');
            return flushResult();
          },
        } as never);
      let context: unknown = {
        kind: 'organization',
        organizationId: 'org-selected',
      };
      const contextSpy = jest
        .spyOn(workspaceContextModule, 'getWorkspaceContextService')
        .mockReturnValue({ getState: () => ({ context }) } as never);
      const daemonProbe = jest
        .spyOn(telemetrySyncRoute, 'getShareRunEligibilityInDaemon')
        .mockImplementation(() => {
          order.push('daemon');
          return Promise.resolve({
            shareable: false,
            reason: 'blocked-by-org-policy',
            auditRetentionDays: 30,
            blockedByOrganizationNames: ['Acme'],
          });
        });
      const inProcessSpy = jest.spyOn(sharedRunSync, 'getShareRunEligibility');
      try {
        registerRunsHandlers(
          { query: jest.fn(), instruction: jest.fn() } as never,
          jest.fn() as never,
        );
        const probe = handlers.get(IPC_CHANNELS.runsShareEligibility);
        expect(probe).toBeDefined();
        await expect(probe?.({}, CHAT)).resolves.toEqual({
          shareable: false,
          reason: 'blocked-by-org-policy',
          auditRetentionDays: 30,
          blockedByOrganizationNames: ['Acme'],
        });
        // Finished turns still buffered in main reach the audit day files
        // the daemon scans before it is asked.
        expect(order).toEqual(['flush', 'daemon']);
        expect(daemonProbe).toHaveBeenLastCalledWith({
          ...CHAT,
          selectedOrganizationId: 'org-selected',
        });
        // Personal (or no) selection is sent as null, never left to the
        // daemon's own stored selection.
        context = { kind: 'personal' };
        daemonProbe.mockResolvedValueOnce({
          shareable: true,
          auditRetentionDays: 7,
        });
        await expect(probe?.({}, CHAT)).resolves.toEqual({
          shareable: true,
          auditRetentionDays: 7,
        });
        expect(daemonProbe).toHaveBeenLastCalledWith({
          ...CHAT,
          selectedOrganizationId: null,
        });
        // A failed flush does not block the probe.
        flushResult = (): Promise<void> =>
          Promise.reject(new Error('disk full'));
        daemonProbe.mockResolvedValueOnce({
          shareable: false,
          reason: 'no-activity',
          auditRetentionDays: 7,
        });
        await expect(probe?.({}, CHAT)).resolves.toEqual({
          shareable: false,
          reason: 'no-activity',
          auditRetentionDays: 7,
        });
        // A daemon main cannot reach is a failure the renderer reports; the
        // share itself still reports the truth. No in-process answer.
        daemonProbe.mockRejectedValueOnce(refusal('unavailable'));
        await expect(probe?.({}, CHAT)).rejects.toThrow();
        // A malformed id is refused before anything is flushed or sent.
        order.length = 0;
        await expect(
          probe?.({}, { ...CHAT, worktreeId: '../x' }),
        ).rejects.toThrow();
        expect(order).toEqual([]);
        expect(inProcessSpy).not.toHaveBeenCalled();
      } finally {
        daemonProbe.mockRestore();
        handleSpy.mockRestore();
        observabilitySpy.mockRestore();
        contextSpy.mockRestore();
        inProcessSpy.mockRestore();
      }
    });

    it('sends no mark cancelled while the session was acquired (review 4)', async () => {
      const { deps, calls } = watchHarness({ account: 'acct-1' });
      await expect(
        markPublicationCommentsSeen(
          { publicationId: 'pub-1', throughRevision: 3 },
          {
            idempotencyKey: 'mark-key',
            beforeSend: () => {
              throw new Error('cancelled');
            },
          },
          deps,
        ),
      ).rejects.toThrow('cancelled');
      expect(calls).toEqual([]);
    });

    it('marks seen under the key, and watches, unwatches and polls best effort', async () => {
      const { deps, calls } = watchHarness({ account: 'acct-1' });
      await markPublicationCommentsSeen(
        { publicationId: 'pub-1', throughRevision: 3 },
        { idempotencyKey: 'mark-key' },
        deps,
      );
      await expect(
        watchPublicationComments({ ...CHAT, externalId: 'run-1' }, deps),
      ).resolves.toBe(true);
      await expect(unwatchPublicationComments(CHAT, deps)).resolves.toBe(true);
      await expect(
        requestPublicationCommentPoll(deps),
      ).resolves.toBeUndefined();
      expect(calls).toMatchObject([
        {
          kind: 'instruction',
          name: 'core.publication.comment.markSeen',
          params: { publicationId: 'pub-1', throughRevision: 3 },
          options: { metadata: { idempotencyKey: 'mark-key' } },
          keyed: true,
        },
        {
          kind: 'instruction',
          name: 'core.publication.comment.watch',
          params: { ...CHAT, externalId: 'run-1' },
          keyed: false,
        },
        {
          kind: 'instruction',
          name: 'core.publication.comment.unwatch',
          params: CHAT,
          keyed: false,
        },
        {
          kind: 'instruction',
          name: 'core.publication.comment.poll',
          params: {},
          keyed: false,
        },
      ]);
      // Watch and unwatch are bounded by their deadline (review 6).
      expect(calls[1]?.options).toHaveProperty('signal');
      expect(calls[2]?.options).toHaveProperty('signal');
      expect(calls[3]?.options).toHaveProperty('signal');
      // A daemon main cannot reach never fails a share, an unshare or focus.
      const down = watchHarness({
        fail: markUnreachable(new Error('down'), 'connection_lost'),
      });
      await expect(
        watchPublicationComments({ ...CHAT, externalId: 'run-1' }, down.deps),
      ).resolves.toBe(false);
      await expect(unwatchPublicationComments(CHAT, down.deps)).resolves.toBe(
        false,
      );
      await expect(
        requestPublicationCommentPoll(down.deps),
      ).resolves.toBeUndefined();
      // A mark it cannot send rejects: the registry is the daemon's alone.
      await expect(
        markPublicationCommentsSeen(
          { publicationId: 'pub-1', throughRevision: 3 },
          { idempotencyKey: 'mark-key' },
          down.deps,
        ),
      ).rejects.toThrow('down');
    });

    it('forwards all five dispatcher comment operations to the daemon route, and sends nothing after a cancel or close', async () => {
      const list = jest.fn(
        (): Promise<{
          comments: null;
          lastSeenCommentRevision: number;
        }> => Promise.resolve({ comments: null, lastSeenCommentRevision: 2 }),
      );
      let beforeSend: (() => void) | undefined;
      const markSeen = jest.fn(
        (
          _params: unknown,
          request: { readonly beforeSend?: () => void },
        ): Promise<{ seenRevision: number; unreadCount: number }> => {
          beforeSend = request.beforeSend;
          return Promise.resolve({ seenRevision: 3, unreadCount: 0 });
        },
      );
      const write = jest.fn<
        Promise<typeof RESULT>,
        [
          PublicationCommentWrite,
          { readonly idempotencyKey: string; readonly signal?: AbortSignal },
        ]
      >(() => Promise.resolve(RESULT));
      const handlers = createDaemonPublicationCommentHandlers({
        list,
        markSeen,
        write,
      });
      const live = new AbortController();
      const context = (signal: AbortSignal, key?: string): never =>
        ({
          signal,
          metadata: key ? { idempotencyKey: key } : {},
          caller: { principalId: 'p' },
        }) as never;
      await expect(
        handlers.queries['core.publication.comment.list'](
          CHAT,
          context(live.signal),
        ),
      ).resolves.toEqual({ comments: null, lastSeenCommentRevision: 2 });
      expect(list).toHaveBeenCalledWith(CHAT, { signal: live.signal });
      // The caller's deadline goes along (review 7).
      const deadlineAt = new Date(Date.now() + 5_000).toISOString();
      await handlers.queries['core.publication.comment.list'](CHAT, {
        signal: live.signal,
        metadata: { deadlineAt },
        caller: { principalId: 'p' },
      } as never);
      expect(list).toHaveBeenLastCalledWith(CHAT, {
        signal: live.signal,
        deadlineAt,
      });
      const params = { publicationId: 'pub-1', throughRevision: 3 };
      await expect(
        handlers.instructions['core.publication.comment.markSeen'](
          params,
          context(live.signal, 'mark-key'),
        ),
      ).resolves.toEqual({ seenRevision: 3, unreadCount: 0 });
      expect(markSeen).toHaveBeenCalledTimes(1);
      expect(markSeen.mock.calls[0]?.[0]).toEqual(params);
      expect(markSeen.mock.calls[0]?.[1]).toMatchObject({
        idempotencyKey: 'mark-key',
      });
      expect(typeof beforeSend).toBe('function');
      const stopped = new AbortController();
      stopped.abort('cancelled');
      await expect(
        handlers.instructions['core.publication.comment.markSeen'](
          params,
          context(stopped.signal, 'mark-2'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      // A deadline only means the caller stopped waiting: the mark still goes.
      const late = new AbortController();
      late.abort('deadline');
      await handlers.instructions['core.publication.comment.markSeen'](
        params,
        context(late.signal, 'mark-3'),
      );
      expect(markSeen).toHaveBeenCalledTimes(2);
      expect(() => beforeSend?.()).not.toThrow();
      // Cancelled once the session is held: the late check refuses it
      // (review 4).
      const held = new AbortController();
      await handlers.instructions['core.publication.comment.markSeen'](
        params,
        context(held.signal, 'mark-4'),
      );
      held.abort('cancelled');
      let refused: unknown;
      try {
        beforeSend?.();
      } catch (error) {
        refused = error;
      }
      expect(refused).toMatchObject({ payload: { kind: 'cancelled' } });

      // All three comment writes forward to the daemon route under the caller's key and signal.
      await expect(
        handlers.instructions['core.publication.comment.create'](
          { ...CHAT, body: 'Hello' },
          context(live.signal, 'create-key'),
        ),
      ).resolves.toEqual(RESULT);
      await expect(
        handlers.instructions['core.publication.comment.reply'](
          { ...CHAT, threadId: 'web:t1', body: 'Reply' },
          context(live.signal, 'reply-key'),
        ),
      ).resolves.toEqual(RESULT);
      await expect(
        handlers.instructions['core.publication.comment.update'](
          { ...CHAT, threadId: 'web:t1', status: 'resolved' },
          context(live.signal, 'update-key'),
        ),
      ).resolves.toEqual(RESULT);
      expect(write).toHaveBeenNthCalledWith(
        1,
        {
          name: 'core.publication.comment.create',
          params: { ...CHAT, body: 'Hello' },
        },
        expect.objectContaining({
          idempotencyKey: 'create-key',
          signal: expect.any(AbortSignal) as unknown,
        }),
      );
      expect(write).toHaveBeenNthCalledWith(
        2,
        {
          name: 'core.publication.comment.reply',
          params: { ...CHAT, threadId: 'web:t1', body: 'Reply' },
        },
        expect.objectContaining({
          idempotencyKey: 'reply-key',
          signal: expect.any(AbortSignal) as unknown,
        }),
      );
      expect(write).toHaveBeenNthCalledWith(
        3,
        {
          name: 'core.publication.comment.update',
          params: { ...CHAT, threadId: 'web:t1', status: 'resolved' },
        },
        expect.objectContaining({
          idempotencyKey: 'update-key',
          signal: expect.any(AbortSignal) as unknown,
        }),
      );
      await expect(
        handlers.instructions['core.publication.comment.create'](
          { ...CHAT, body: 'Cancelled' },
          context(stopped.signal, 'cancelled-create'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      expect(write).toHaveBeenCalledTimes(3);

      // Closing the runtime cancels any in-flight dispatcher write and waits
      // for it to settle, then refuses further writes and marks before dispatch.
      let finishPendingWrite: (() => void) | undefined;
      let forwardedSignal: AbortSignal | undefined;
      write.mockImplementationOnce(
        (
          _write: PublicationCommentWrite,
          request: { readonly signal?: AbortSignal },
        ) => {
          forwardedSignal = request.signal;
          return new Promise<typeof RESULT>((resolve) => {
            finishPendingWrite = (): void => resolve(RESULT);
          });
        },
      );
      const pendingWrite = handlers.instructions[
        'core.publication.comment.create'
      ]({ ...CHAT, body: 'In flight' }, context(live.signal, 'in-flight-key'));
      expect(forwardedSignal?.aborted).toBe(false);
      let closeSettled = false;
      const closingPromise = handlers.close().then(() => {
        closeSettled = true;
      });
      await Promise.resolve();
      expect(forwardedSignal?.aborted).toBe(true);
      expect(closeSettled).toBe(false);
      finishPendingWrite?.();
      await expect(pendingWrite).resolves.toEqual(RESULT);
      await closingPromise;
      expect(closeSettled).toBe(true);
      await expect(
        handlers.instructions['core.publication.comment.create'](
          { ...CHAT, body: 'After close' },
          context(live.signal, 'after-close-create'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      await expect(
        handlers.instructions['core.publication.comment.markSeen'](
          params,
          context(live.signal, 'after-close-mark'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      expect(write).toHaveBeenCalledTimes(4);
      expect(markSeen).toHaveBeenCalledTimes(3);
    });

    it('retries when a cached session is reconnecting, and names the signed-in account on every open, reopening on a change (review 2)', async () => {
      const first = relaySession({ clientThrows: 1 });
      let account: string | undefined = 'acct-1';
      const change: { listener: (() => void) | null } = { listener: null };
      let sessions = 0;
      const stop = startPublicationCommentRelay(() => undefined, {
        session: () => {
          sessions += 1;
          return Promise.resolve(first.session);
        },
        account: () => Promise.resolve(account),
        onAccountChange: (listener) => {
          change.listener = listener;
          return (): void => {
            change.listener = null;
          };
        },
        retryMs: 1,
      });
      // The client getter threw: a retry opens the stream.
      for (let i = 0; i < 50 && first.opened.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(sessions).toBe(2);
      expect(first.accounts).toEqual(['acct-1']);
      // Signed out, then in as another account: each reopens.
      account = undefined;
      change.listener?.();
      for (let i = 0; i < 50 && first.opened.length < 2; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      account = 'acct-2';
      change.listener?.();
      for (let i = 0; i < 50 && first.opened.length < 3; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(first.accounts).toEqual(['acct-1', undefined, 'acct-2']);
      stop();
      expect(change.listener).toBeNull();
    });

    it('never lets a retry armed before lease recovery replace the stream recovery opened (review 12)', async () => {
      const first = relaySession({ failOpens: 1 });
      const stop = startPublicationCommentRelay(() => undefined, {
        session: () => Promise.resolve(first.session),
        account: () => Promise.resolve('acct-1'),
        onAccountChange: () => (): void => undefined,
        retryMs: 40,
      });
      // The first open fails and arms a retry.
      for (let i = 0; i < 50 && first.opened.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 1));
      await settle();
      // Lease recovery opens a replacement before the retry fires.
      first.reconnect();
      for (let i = 0; i < 50 && first.opened.length < 2; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 1));
      // Well past the retry's delay: nothing reopens, nothing is closed.
      await new Promise((resolve) => setTimeout(resolve, 120));
      await settle();
      expect(first.opened).toHaveLength(2);
      expect(first.closes()).toBe(0);
      stop();
      // A retry already acquiring its session when recovery opens backs off.
      const again = relaySession({ failOpens: 1 });
      let sessions = 0;
      const gate: { hand: (() => void) | null } = { hand: null };
      const stopAgain = startPublicationCommentRelay(() => undefined, {
        session: () => {
          sessions += 1;
          if (sessions !== 2) return Promise.resolve(again.session);
          return new Promise((resolve) => {
            gate.hand = (): void => resolve(again.session);
          });
        },
        account: () => Promise.resolve('acct-1'),
        onAccountChange: () => (): void => undefined,
        retryMs: 1,
      });
      for (let i = 0; i < 100 && sessions < 2; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      again.reconnect();
      for (let i = 0; i < 50 && again.opened.length < 2; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 1));
      gate.hand?.();
      await settle();
      expect(again.opened).toHaveLength(2);
      expect(again.closes()).toBe(0);
      stopAgain();
    });

    it('closes a stream superseded while it opened, and one that ended (review 6)', async () => {
      const first = relaySession({ holdOpens: 1 });
      const stop = startPublicationCommentRelay(() => undefined, {
        session: () => Promise.resolve(first.session),
        account: () => Promise.resolve('acct-1'),
        onAccountChange: () => (): void => undefined,
        retryMs: 1,
      });
      for (let i = 0; i < 50 && first.opened.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      // A new lease supersedes the open still in flight.
      first.reconnect();
      for (let i = 0; i < 50 && first.opened.length < 2; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      first.release();
      await settle();
      expect(first.closes()).toBe(1);
      // The daemon ends the live stream: its handle is closed too, once,
      // though the relay then aborts it as it reopens.
      first.end();
      await settle();
      expect(first.closes()).toBe(2);
      stop();
    });

    it('settles a watch or unwatch the daemon never answers, and reports it (review 6)', async () => {
      const failures: string[] = [];
      const silent: PublicationCommentWatchDeps = {
        signedInAccountId: () => Promise.resolve('acct-1'),
        onDaemon: () => new Promise(() => undefined),
        reportWatchFailure: (operation) => {
          failures.push(operation);
        },
        watchDeadlineMs: 5,
      };
      await expect(
        watchPublicationComments({ ...CHAT, externalId: 'run-1' }, silent),
      ).resolves.toBe(false);
      await expect(unwatchPublicationComments(CHAT, silent)).resolves.toBe(
        false,
      );
      // The focus poll is bounded the same way (review 6 sweep).
      await expect(
        requestPublicationCommentPoll(silent),
      ).resolves.toBeUndefined();
      expect(failures).toEqual([
        'core.publication.comment.watch',
        'core.publication.comment.unwatch',
      ]);
    });

    it('retries the stream when the account cannot be read, rather than opening it signed out (review 3)', async () => {
      const first = relaySession();
      const read = (value: unknown): CanopyCloudAccountReadResult =>
        value as CanopyCloudAccountReadResult;
      let reads = 0;
      const stop = startPublicationCommentRelay(() => undefined, {
        session: () => Promise.resolve(first.session),
        // The store cannot be read once, then reads the signed-in account.
        account: relayAccountOf(
          () => {
            reads += 1;
            return Promise.resolve(
              reads === 1
                ? read({ status: 'error', error: new Error('unreadable') })
                : read({ status: 'ok', entry: { account: { id: 'acct-1' } } }),
            );
          },
          () => Promise.resolve(),
        ),
        onAccountChange: () => (): void => undefined,
        retryMs: 1,
      });
      for (let i = 0; i < 50 && first.opened.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(reads).toBe(2);
      expect(first.accounts).toEqual(['acct-1']);
      stop();
    });

    it('opens the events stream again when opening fails or the stream ends under a live lease (review 1)', async () => {
      const first = relaySession({ failOpens: 1 });
      const stop = startPublicationCommentRelay(() => undefined, {
        session: () => Promise.resolve(first.session),
        account: () => Promise.resolve('acct-1'),
        onAccountChange: () => (): void => undefined,
        retryMs: 1,
      });
      // The first open is refused: a retry opens it.
      for (let i = 0; i < 50 && first.opened.length < 2; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(first.opened).toHaveLength(2);
      // The daemon ends the stream: it opens again.
      first.end();
      for (let i = 0; i < 50 && first.opened.length < 3; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(first.opened).toHaveLength(3);
      stop();
    });

    it("relays the daemon's events, reopens on a new lease, retries a session it cannot open, and stops", async () => {
      const emitted: unknown[] = [];
      const first = relaySession();
      let attempts = 0;
      const stop = startPublicationCommentRelay(
        (event) => emitted.push(event),
        {
          session: () => {
            attempts += 1;
            return attempts === 1
              ? Promise.reject(new Error('daemon starting'))
              : Promise.resolve(first.session);
          },
          account: () => Promise.resolve('acct-1'),
          onAccountChange: () => (): void => undefined,
          retryMs: 1,
        },
      );
      for (let i = 0; i < 50 && first.opened.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(attempts).toBe(2);
      expect(first.opened).toEqual(['core.publication.comment.events']);
      const event = {
        ...CHAT,
        externalId: 'run-1',
        commentRevision: 4,
        lastSeenCommentRevision: 1,
        unreadCommentCount: 3,
        ownCommentsOnly: false,
      };
      first.push(event);
      await settle();
      expect(emitted).toEqual([event]);
      // A new daemon lease opens the stream again.
      first.reconnect();
      await settle();
      expect(first.opened).toHaveLength(2);
      first.push({ ...event, commentRevision: 5 });
      await settle();
      expect(emitted).toHaveLength(2);
      stop();
      first.reconnect();
      await settle();
      expect(first.opened).toHaveLength(2);
    });
  });
}
