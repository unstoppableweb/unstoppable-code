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
import {
  PUBLICATION_COMMENT_ERROR_CODES,
  PUBLICATION_SHARE_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import {
  listRunCommentsForIpc,
  markRunCommentsSeenForIpc,
} from '../../ipc/runs';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import type { CanopyCloudAccountReadResult } from '../../lib/canopy-cloud-account-store';
import type { ElectronDaemonSession } from '../../canopy-runtime/electron-daemon-connection';
import { createCorePublicationAdapter } from '../../canopy-runtime/core-publication-adapter';
import {
  listPublicationComments,
  markPublicationCommentsSeen,
  requestPublicationCommentPoll,
  sendPublicationCommentWrite,
  relayAccountOf,
  signedInAccountIdOf,
  isNotWatchedMark,
  startPublicationCommentRelay,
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
  registerSharedRunCommentWatchRouteSuite();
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
      // The dispatcher's list, served by the adapter as in production.
      const adapter = createCorePublicationAdapter({
        list: (chat, request) =>
          listPublicationComments(chat, request, clocked),
        markSeen: markPublicationCommentsSeen,
      });
      const dispatcher = {
        query: async (_name: string, params: unknown): Promise<unknown> =>
          await adapter.queries['core.publication.comment.list'](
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

    it("forwards the dispatcher's list and markSeen to the daemon, and sends no mark after a cancel", async () => {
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
      const adapter = createCorePublicationAdapter({ list, markSeen });
      const live = new AbortController();
      const context = (signal: AbortSignal, key?: string): never =>
        ({
          signal,
          metadata: key ? { idempotencyKey: key } : {},
          caller: { principalId: 'p' },
        }) as never;
      await expect(
        adapter.queries['core.publication.comment.list'](
          CHAT,
          context(live.signal),
        ),
      ).resolves.toEqual({ comments: null, lastSeenCommentRevision: 2 });
      expect(list).toHaveBeenCalledWith(CHAT, { signal: live.signal });
      // The caller's deadline goes along (review 7).
      const deadlineAt = new Date(Date.now() + 5_000).toISOString();
      await adapter.queries['core.publication.comment.list'](CHAT, {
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
        adapter.instructions['core.publication.comment.markSeen'](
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
        adapter.instructions['core.publication.comment.markSeen'](
          params,
          context(stopped.signal, 'mark-2'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      // A deadline only means the caller stopped waiting: the mark still goes.
      const late = new AbortController();
      late.abort('deadline');
      await adapter.instructions['core.publication.comment.markSeen'](
        params,
        context(late.signal, 'mark-3'),
      );
      expect(markSeen).toHaveBeenCalledTimes(2);
      expect(() => beforeSend?.()).not.toThrow();
      // Cancelled once the session is held: the late check refuses it
      // (review 4).
      const held = new AbortController();
      await adapter.instructions['core.publication.comment.markSeen'](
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
