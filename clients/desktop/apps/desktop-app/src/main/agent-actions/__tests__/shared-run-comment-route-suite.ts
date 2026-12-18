/**
 * CAN-10301 (A1) golden suite, run by conformance.test.ts: Electron main
 * sends the shared-run comment writes (runs:comments create, reply and
 * setStatus, and the shared_run.comment.* agent actions) to core-daemon,
 * bound to its signed-in account under the caller's key. Signed in, the
 * daemon is the only writer: a write it declines before sending is a typed,
 * retryable failure. Signed out, the write runs in process. A daemon it
 * cannot reach is a typed failure; a reply lost or abandoned once the call
 * reached the daemon is an uncertain send, and such a key never goes to a
 * replacement daemon.
 */
import { CanopyOperationError } from '@canopy/core-runtime';
import { PUBLICATION_COMMENT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import type { CanopyCloudAccountReadResult } from '../../lib/canopy-cloud-account-store';
import {
  sendPublicationCommentWrite,
  signedInAccountIdOf,
  type PublicationCommentRouteDeps,
  type PublicationCommentWrite,
} from '../../lib/daemon-publication-comment-route';

const CHAT = { projectId: 'proj-a', worktreeId: 'wt-a', chatId: 'chat-a' };
const RESULT = {
  comments: { commentThreads: [], commentRevision: 1, viewerUserId: 'u1' },
};
const IN_PROCESS = {
  comments: { commentThreads: [], commentRevision: 9, viewerUserId: 'u1' },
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
  inProcess: jest.Mock<Promise<typeof IN_PROCESS>, []>;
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
    inProcess: jest.fn(() => Promise.resolve(IN_PROCESS)),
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
  describe('CAN-10301 main sends the shared-run comment writes to core-daemon', () => {
    it('sends each write by name under the key, bound to the signed-in account', async () => {
      const { deps, sent, inProcess } = harness({ account: 'acct-1' });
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
            inProcess,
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
      expect(inProcess).not.toHaveBeenCalled();
    });

    it('runs in process only when signed out; a daemon decline is a typed, retryable failure', async () => {
      const signedOut = harness({});
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'k1' },
          signedOut.inProcess,
          signedOut.deps,
        ),
      ).resolves.toEqual(IN_PROCESS);
      expect(signedOut.sent).toEqual([]);

      const declined = harness({
        account: 'acct-1',
        answer: (): Promise<unknown> =>
          Promise.reject(refusal('capability_unavailable')),
      });
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'k2' },
          declined.inProcess,
          declined.deps,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(declined.sent).toHaveLength(1);
      expect(declined.inProcess).not.toHaveBeenCalled();
    });

    it('never runs in process after any other daemon answer', async () => {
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
          down.inProcess,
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
          lost.inProcess,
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
          refused.inProcess,
          refused.deps,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
      for (const run of [down, lost, refused])
        expect(run.inProcess).not.toHaveBeenCalled();
    });

    it('never sends a key that may have landed to a replacement daemon', async () => {
      const options: Parameters<typeof harness>[0] = { account: 'acct-1' };
      const run = harness(options);
      const send = (key: string): Promise<unknown> =>
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: key },
          run.inProcess,
          run.deps,
        );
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
      // Signed out, a key only the daemon holds a receipt for never runs in
      // process, where it would be sent again.
      delete options.account;
      await expect(send('landed')).rejects.toMatchObject({
        payload: { code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN },
      });
      expect(run.inProcess).not.toHaveBeenCalled();
    });

    it('refuses a write when the account cannot be read, rather than writing in process', async () => {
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
      // The route never falls to the in-process writer on a failed read.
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
          run.inProcess,
          deps,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(run.inProcess).not.toHaveBeenCalled();
      expect(run.sent).toEqual([]);
    });

    it('never sends a key main wrote in process to the daemon', async () => {
      // A credential stored without an account id writes in process; once a
      // refresh adds the id, a replay of that key must not reach the daemon,
      // which has no receipt for it.
      const options: Parameters<typeof harness>[0] = {};
      const run = harness(options);
      const send = (key: string): Promise<unknown> =>
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: key },
          run.inProcess,
          run.deps,
        );
      await expect(send('keyless')).resolves.toEqual(IN_PROCESS);
      options.account = 'acct-1';
      await expect(send('keyless')).rejects.toMatchObject({
        payload: {
          code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
          retry: { kind: 'never' },
        },
      });
      expect(run.sent).toEqual([]);
      // Refused in process before anything was sent (no account): the key
      // may go to the daemon later.
      delete options.account;
      run.inProcess.mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'unauthenticated',
          message: 'Sign in to send this comment.',
          retry: {
            kind: 'after_refresh',
            resource: 'core.publication.comment.list',
          },
        }),
      );
      await expect(send('signed-out')).rejects.toMatchObject({
        payload: { kind: 'unauthenticated' },
      });
      options.account = 'acct-1';
      await expect(send('signed-out')).resolves.toEqual(RESULT);
      expect(run.sent).toHaveLength(1);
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
        run.inProcess,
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
          run.inProcess,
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
          run.inProcess,
          run.deps,
        ),
      ).rejects.toBe(expired);
      run.restart();
      answer = (): Promise<unknown> => Promise.resolve(RESULT);
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'expired' },
          run.inProcess,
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
          run.inProcess,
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
          run.inProcess,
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
      run.inProcess.mockImplementation(() =>
        Promise.reject(refusal('unauthenticated')),
      );
      const first = sendPublicationCommentWrite(
        CREATE,
        { idempotencyKey: 'overlap' },
        run.inProcess,
        signedOut,
      ).catch((error: unknown) => error);
      const second = sendPublicationCommentWrite(
        CREATE,
        { idempotencyKey: 'overlap' },
        run.inProcess,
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
          run.inProcess,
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
            run.inProcess,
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
          run.inProcess,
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
          run.inProcess,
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
          run.inProcess,
          run.deps,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      expect(run.sent).toEqual([]);
      run.restart();
      await expect(
        sendPublicationCommentWrite(
          CREATE,
          { idempotencyKey: 'early' },
          run.inProcess,
          run.deps,
        ),
      ).resolves.toEqual(RESULT);
      expect(run.sent).toHaveLength(1);
    });
  });
}
