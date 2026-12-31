import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  PUBLICATION_COMMENT_ERROR_CODES,
  PUBLICATION_SHARE_ERROR_CODES,
  type CanopyRetryDirective,
  type CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
  type PublicationCommentEvent,
  type PublicationCommentListResult,
  type PublicationCommentMarkSeenParams,
  type PublicationCommentMutationResult,
  type PublicationRunUnshareResult,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import {
  classifyError,
  readErrorClassification,
} from '@canopy/protocol/app-errors/classification';
import { logMainProcessWarn } from './main-process-logging';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import type { DesktopInstructionDefinitions } from '../canopy-runtime/desktop-instruction-definitions';
import type { DesktopQueryDefinitions } from '../canopy-runtime/desktop-query-definitions';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountReadResult,
} from './canopy-cloud-account-store';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import {
  getIntegrationCredentialSession,
  runOnDaemon,
} from './daemon-integration-credential-seam-route';

/*
 * CAN-10301 / CAN-9907: all shared-run comment writes (the runs:comments
 * create, reply and setStatus channels, and the shared_run.comment.* agent
 * actions) go to core-daemon, which sends them to the hosted runs routes with
 * its own Cloud account, bound to main's signed-in account. They ride the
 * integration-credential session, whose desktop peer the daemon grants
 * `core.publication.write` (socket delta 0).
 *
 * The daemon is the only writer on macOS, Linux and Windows (win32: true):
 * a write it declines before sending (`capability_unavailable`: a chat scope
 * it does not serve, a chat store only main migrates, an account it has not
 * provisioned, a capability list that does not name run comments) is a typed,
 * retryable failure, never an in-process write. Signed out, writes fail
 * directly as `unauthenticated`; a legacy credential stored without an account
 * id refreshes once through `relayAccountOf` and routes to core-daemon (or
 * fails retryably under the same key). A daemon that cannot be reached is a
 * typed, retryable failure; a reply lost or abandoned once the call reached
 * the daemon is an uncertain send, never retried.
 */

type CommentWriteDefinitions =
  typeof CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS;
type CommentWriteName = keyof CommentWriteDefinitions;

export type PublicationCommentWrite = {
  [Name in CommentWriteName]: {
    readonly name: Name;
    readonly params: z.input<CommentWriteDefinitions[Name]['params']>;
  };
}[CommentWriteName];

export interface PublicationCommentWriteRequest {
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
}

function sendUncertain(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: PUBLICATION_COMMENT_ERROR_CODES.SEND_UNCERTAIN,
      message:
        'The comment may have been saved. Reload the comments before sending it again.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

// Each write by name, so the census sees what main sends.
function send(
  client: ElectronDaemonClient,
  write: PublicationCommentWrite,
  options: {
    readonly metadata: object;
    readonly signal?: AbortSignal;
  },
): Promise<PublicationCommentMutationResult> {
  switch (write.name) {
    case 'core.publication.comment.create':
      return client.instruction(
        'core.publication.comment.create',
        write.params,
        options,
      );
    case 'core.publication.comment.reply':
      return client.instruction(
        'core.publication.comment.reply',
        write.params,
        options,
      );
    case 'core.publication.comment.update':
      return client.instruction(
        'core.publication.comment.update',
        write.params,
        options,
      );
  }
}

/** What the route reads and sends through; the defaults are main's own. */
export interface PublicationCommentRouteDeps {
  /**
   * Main's signed-in Cloud account id, or undefined when signed out. Rejects
   * when the account cannot be read, so a signed-in write never runs in
   * process for want of an id.
   */
  readonly signedInAccountId: () => Promise<string | undefined>;
  /** The integration-credential session's keyed call (runOnDaemon). */
  readonly onDaemon: <T>(
    run: (client: ElectronDaemonClient) => Promise<T>,
  ) => Promise<T>;
  /**
   * Each key whose write may have landed, with the daemon connection holding
   * its receipt (a replacement daemon has none). Unbounded, like the daemon's
   * own sent keys.
   */
  readonly landed: Map<string, WeakRef<ElectronDaemonClient>>;
}

/**
 * The account id a read names: undefined only for a read that found no
 * account (or one stored without an id). A read that failed is a typed,
 * retryable refusal, since the person may well be signed in.
 */
export function signedInAccountIdOf(
  read: CanopyCloudAccountReadResult,
): string | undefined {
  if (read.status !== 'ok')
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'Your cloud account could not be read. Try again.',
        retry: { kind: 'same_idempotency_key' },
      },
      read.error,
    );
  return read.entry?.account?.id;
}

const WRITE_ACCOUNT = relayAccountOf(
  readCanopyCloudAccountWithStatus,
  refreshCommentAccount,
  { kind: 'same_idempotency_key' },
);

const MAIN_DEPS: PublicationCommentRouteDeps = {
  signedInAccountId: WRITE_ACCOUNT,
  onDaemon: (run) => runOnDaemon(true, run),
  landed: new Map(),
};

/** Nothing was sent: the same key may send again. */
function notSent(message: string, cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message,
      retry: { kind: 'same_idempotency_key' },
    },
    cause,
  );
}

/**
 * Whether a daemon answer proves the hosted write was not sent: a decline
 * before sending (`capability_unavailable`), or the daemon's own mark
 * (`details.sent: false`: refused before sending, or refused or rolled back
 * by the Cloud). A retry directive is no proof: a landed key's replay that
 * fails its re-read is retryable under the key and still landed. Any other
 * answer after dispatch, a lease's `not_found` included, may follow a
 * committed write.
 */
function provedUnsent(error: CanopyOperationError): boolean {
  return (
    error.payload.kind === 'capability_unavailable' ||
    markedNotSent(error.payload.details)
  );
}

function markedNotSent(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    Reflect.get(details, 'sent') === false
  );
}

/**
 * Sends one comment write to core-daemon under the request's key. A key that
 * may have landed is never sent to a different daemon connection, which has
 * no receipt for it.
 */
/**
 * A dispatch's reservation of its key (CAN-10351): the record it replaced,
 * and whether its call has proved it sent nothing. A record outside this map
 * is a send that may have landed.
 */
interface Reservation {
  readonly earlier: WeakRef<ElectronDaemonClient> | undefined;
  unsent: boolean;
}
const reservations = new WeakMap<WeakRef<ElectronDaemonClient>, Reservation>();

/**
 * The newest record that still holds the key: a reservation in flight, or a
 * send that may have landed. Reservations proven unsent are skipped.
 */
function heldRecord(
  record: WeakRef<ElectronDaemonClient> | undefined,
): WeakRef<ElectronDaemonClient> | undefined {
  let current = record;
  while (current) {
    const reservation = reservations.get(current);
    if (!reservation?.unsent) return current;
    current = reservation.earlier;
  }
  return undefined;
}

export async function sendPublicationCommentWrite(
  write: PublicationCommentWrite,
  request: PublicationCommentWriteRequest,
  deps: PublicationCommentRouteDeps = MAIN_DEPS,
): Promise<PublicationCommentMutationResult> {
  const id = `${write.name}\u0000${request.idempotencyKey}`;
  let expectedCloudAccountId: string | undefined;
  try {
    expectedCloudAccountId = await deps.signedInAccountId();
  } catch (error) {
    // A key that already dispatched to a daemon may have landed: never answer
    // with a retryable error (such as `same_idempotency_key` from a failed
    // legacy credential refresh or unreadable account).
    if (heldRecord(deps.landed.get(id)) !== undefined)
      throw sendUncertain(error);
    throw error;
  }
  // Read after the account read: a same-key call may have dispatched to the
  // daemon meanwhile.
  const prior = heldRecord(deps.landed.get(id));
  if (!expectedCloudAccountId) {
    // Only the daemon holds this key's receipt: never report it as unsent.
    if (prior !== undefined) throw sendUncertain(undefined);
    throw new CanopyOperationError({
      kind: 'unauthenticated',
      message: 'The cloud account is not signed in.',
      retry: {
        kind: 'after_refresh',
        resource: 'core.publication.comment.list',
      },
    });
  }
  const metadata = {
    idempotencyKey: request.idempotencyKey,
    expectedCloudAccountId,
  };
  let taker: ElectronDaemonClient | undefined;
  let pin: WeakRef<ElectronDaemonClient> | undefined;
  // Drops this call's reservation once the daemon proves this call sent
  // nothing. The key falls back to the newest earlier record that still
  // holds it: a reservation in flight, or a send that may have landed.
  const unpin = (): void => {
    if (!pin) return;
    const reservation = reservations.get(pin);
    if (!reservation) return;
    reservation.unsent = true;
    if (deps.landed.get(id) !== pin) return;
    const held = heldRecord(reservation.earlier);
    if (held) deps.landed.set(id, held);
    else deps.landed.delete(id);
  };
  try {
    const result = await deps.onDaemon((client) => {
      // Read now, not before the account read: a same-key call dispatched
      // meanwhile has reserved the key (CAN-10351).
      const current = deps.landed.get(id);
      // Only another daemon connection holds a receipt for a key that may
      // have landed.
      if (current !== undefined && current.deref() !== client)
        return Promise.reject(sendUncertain(undefined));
      // Stopped before dispatch: nothing reaches the daemon.
      if (request.signal?.aborted)
        return Promise.reject(
          new CanopyOperationError({
            kind: 'cancelled',
            message: 'The comment was cancelled before it was sent.',
            retry: { kind: 'never' },
          }),
        );
      taker = client;
      // Reserved at dispatch, so a concurrent same-key call that reaches a
      // replacement daemon is refused instead of sent (CAN-10351).
      pin = new WeakRef(client);
      reservations.set(pin, { earlier: current, unsent: false });
      deps.landed.set(id, pin);
      return send(client, write, {
        metadata,
        ...(request.signal ? { signal: request.signal } : {}),
      });
    });
    if (taker) deps.landed.set(id, new WeakRef(taker));
    return result;
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    if (!taker) {
      if (daemonUnreachableReason(error) !== null)
        throw notSent(
          'The background service is unavailable. Try again.',
          error,
        );
      throw error;
    }
    if (error.payload.kind === 'capability_unavailable') {
      unpin();
      throw notSent(
        'The background service cannot send this comment right now. Try again.',
        error,
      );
    }
    // The call reached the daemon, which may have sent the hosted write: a
    // lost connection or a Stop leaves its answer unknown, whatever retry
    // the connection tagged it with.
    if (
      daemonUnreachableReason(error) !== null ||
      error.payload.kind === 'cancelled'
    ) {
      deps.landed.set(id, new WeakRef(taker));
      throw sendUncertain(error);
    }
    if (provedUnsent(error)) unpin();
    else deps.landed.set(id, new WeakRef(taker));
    throw error;
  }
}

/*
 * CAN-10301 (A2): core-daemon is the single writer of the shared-run comments
 * registry and runs its poller. Main reads a chat's comments and marks them
 * seen there, watches a run on share and stops on unshare, asks for an early
 * poll on window focus, and relays the daemon's comment events to its
 * windows as runs:comments:updated. Every call rides the
 * integration-credential session; a daemon main cannot reach is a typed
 * failure, never an in-process registry write.
 */

/** The daemon calls the registry reads and watch make; tests replace them. */
export interface PublicationCommentWatchDeps {
  readonly signedInAccountId: () => Promise<string | undefined>;
  readonly onDaemon: <T>(
    keyed: boolean,
    run: (client: ElectronDaemonClient) => Promise<T>,
  ) => Promise<T>;
  /** A watch or unwatch the daemon did not take (review 5). */
  readonly reportWatchFailure?: (operation: string, error: unknown) => void;
  /** How long a watch or unwatch may take; 10 s by default (review 6). */
  readonly watchDeadlineMs?: number;
  /** The clock the early-poll throttle reads; `Date.now` by default. */
  readonly now?: () => number;
}

const WATCH_DEADLINE_MS = 10_000;

/**
 * Runs a watch or unwatch within `ms`, session acquisition included: a
 * daemon that never answers fails the call, so a finished share or unshare
 * still settles (review 6).
 */
function withinDeadline<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`No answer from the daemon within ${ms} ms.`));
    }, ms);
    timer.unref?.();
  });
  return Promise.race([work(controller.signal), expired]).finally(() => {
    clearTimeout(timer);
  });
}

// List and the relay read the account with `same_request` retry; writes use
// `WRITE_ACCOUNT` above with `same_idempotency_key`.
const COMMENT_ACCOUNT = relayAccountOf(
  readCanopyCloudAccountWithStatus,
  refreshCommentAccount,
);

const WATCH_DEPS: PublicationCommentWatchDeps = {
  signedInAccountId: COMMENT_ACCOUNT,
  onDaemon: runOnDaemon,
  reportWatchFailure: (operation, error) => {
    logMainProcessWarn(`[shared-run-comments] ${operation} failed`, error);
  },
};

/**
 * Whether a markSeen refusal is the daemon's own "no watched run" answer,
 * which reads as nothing seen and nothing unread. Any other not_found, such
 * as one for an expired lease, is an error the caller must see, so the
 * renderer records the failed mark (review 5).
 */
export function isNotWatchedMark(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'not_found' &&
    error.payload.code === PUBLICATION_SHARE_ERROR_CODES.NOT_FOUND
  );
}

export interface SharedRunCommentChatRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** A chat's comments and its seen marker, read by the daemon. */
export async function listPublicationComments(
  chat: SharedRunCommentChatRef,
  request: {
    readonly signal?: AbortSignal;
    /** The caller's deadline, so the daemon ends its hosted read then. */
    readonly deadlineAt?: string;
  } = {},
  deps: PublicationCommentWatchDeps = WATCH_DEPS,
): Promise<PublicationCommentListResult> {
  let expectedCloudAccountId: string | undefined;
  try {
    expectedCloudAccountId = await deps.signedInAccountId();
  } catch (error) {
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'Your cloud account could not be read. Try again.',
        retry: { kind: 'same_request' },
      },
      error,
    );
  }
  const params = {
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  };
  return deps.onDaemon(false, (client) =>
    client.query('core.publication.comment.list', params, {
      ...(expectedCloudAccountId || request.deadlineAt
        ? {
            metadata: {
              ...(expectedCloudAccountId ? { expectedCloudAccountId } : {}),
              // The daemon aborts its hosted read at the caller's deadline,
              // not only at its own port timeout (review 7).
              ...(request.deadlineAt ? { deadlineAt: request.deadlineAt } : {}),
            },
          }
        : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    }),
  );
}

/** Marks a run's comments seen in the daemon's registry, under `key`. */
export function markPublicationCommentsSeen(
  params: PublicationCommentMarkSeenParams,
  request: {
    readonly idempotencyKey: string;
    /** Throws to send nothing; runs once the session is held (review 4). */
    readonly beforeSend?: () => void;
  },
  deps: PublicationCommentWatchDeps = WATCH_DEPS,
): Promise<{ seenRevision: number; unreadCount: number }> {
  const { idempotencyKey } = request;
  return deps.onDaemon(true, async (client) => {
    request.beforeSend?.();
    return client.instruction('core.publication.comment.markSeen', params, {
      metadata: { idempotencyKey },
    });
  });
}

/** Watches a shared run's comments; false when the daemon did not take it. */
export function watchPublicationComments(
  target: SharedRunCommentChatRef & { readonly externalId: string },
  deps: PublicationCommentWatchDeps = WATCH_DEPS,
): Promise<boolean> {
  const params = {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
    externalId: target.externalId,
  };
  return withinDeadline(deps.watchDeadlineMs ?? WATCH_DEADLINE_MS, (signal) =>
    deps.onDaemon(false, (client) =>
      client.instruction('core.publication.comment.watch', params, { signal }),
    ),
  ).then(
    () => true,
    (error: unknown) => {
      deps.reportWatchFailure?.('core.publication.comment.watch', error);
      return false;
    },
  );
}

/** Stops watching a chat's run; false when the daemon did not answer. */
export function unwatchPublicationComments(
  chat: SharedRunCommentChatRef,
  deps: PublicationCommentWatchDeps = WATCH_DEPS,
): Promise<boolean> {
  const params = {
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  };
  return withinDeadline(deps.watchDeadlineMs ?? WATCH_DEADLINE_MS, (signal) =>
    deps.onDaemon(false, (client) =>
      client.instruction('core.publication.comment.unwatch', params, {
        signal,
      }),
    ),
  ).then(
    () => true,
    (error: unknown) => {
      deps.reportWatchFailure?.('core.publication.comment.unwatch', error);
      return false;
    },
  );
}

/**
 * Unshares a chat's run on core-daemon (CAN-9910, runs:unshare): the daemon
 * deletes the hosted run as main's signed-in account and ends the chat's
 * comment watch. Signed out, nothing is sent; the account is read again once
 * the session is held, so a sign-out or switch while it was acquired sends
 * nothing either. A daemon main cannot reach before dispatch is a typed,
 * retryable failure, never an in-process delete. Once dispatched, a lost
 * answer is never retried: the delete may have landed, and a re-share reuses
 * the chat's run key. Sign-in and outage refusals keep their app codes, as
 * main's Cloud client classified them, except a delete that may have
 * landed, which keeps its reload message.
 */
export async function unsharePublicationRun(
  chat: SharedRunCommentChatRef,
  deps: PublicationCommentWatchDeps = WATCH_DEPS,
): Promise<PublicationRunUnshareResult> {
  const signedOut = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'unauthenticated',
      message: 'Sign in to your cloud account to stop sharing this run.',
      retry: { kind: 'never' },
    });
  const params = {
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  };
  let dispatched = false;
  try {
    const expectedCloudAccountId = await deps.signedInAccountId();
    if (!expectedCloudAccountId) throw signedOut();
    return await deps.onDaemon(false, async (client) => {
      if ((await deps.signedInAccountId()) !== expectedCloudAccountId)
        throw signedOut();
      dispatched = true;
      return client.instruction('core.publication.run.unshare', params, {
        metadata: { expectedCloudAccountId },
      });
    });
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    const failure =
      dispatched && daemonUnreachableReason(error) !== null
        ? new CanopyOperationError(
            {
              kind: 'unavailable',
              message:
                'The run may already be unshared. Reload before trying again.',
              retry: { kind: 'never' },
            },
            error,
          )
        : error;
    // An outage nothing was sent for presents as one (its copy says try
    // again); a delete that may have landed (retry never) keeps its reload
    // message, since a retry after a re-share could delete the newer run.
    if (readErrorClassification(failure) === undefined) {
      if (failure.payload.kind === 'unauthenticated')
        throw classifyError(failure, 'external.sign_in_required');
      if (
        failure.payload.kind === 'unavailable' &&
        failure.payload.retry.kind !== 'never'
      )
        throw classifyError(failure, 'external.service_unavailable');
    }
    throw failure;
  }
}

/** At most one early poll request a minute, from focus and lists alike. */
const POLL_REQUEST_MIN_MS = 60_000;
// Per deps: production shares WATCH_DEPS, so one throttle for the process.
const lastPollRequestAt = new WeakMap<PublicationCommentWatchDeps, number>();

/**
 * Window focus and the comments dialog's list ask the daemon for an early
 * comment poll. Main sends at most one a minute (CAN-10301 A3), so a burst
 * of focus changes or lists never becomes a burst of calls; the daemon
 * throttles to one a minute again. Best effort: the five-minute poll runs
 * regardless. The poll stays unkeyed: a repeat inside that minute starts
 * nothing, so a key would add no safety, and older mains send none.
 */
export function requestPublicationCommentPoll(
  deps: PublicationCommentWatchDeps = WATCH_DEPS,
): Promise<void> {
  const now = (deps.now ?? Date.now)();
  const last = lastPollRequestAt.get(deps);
  if (last !== undefined && now - last < POLL_REQUEST_MIN_MS)
    return Promise.resolve();
  lastPollRequestAt.set(deps, now);
  // Bounded like watch: every window focus sends one, so a daemon that
  // never answers can't pile them up (review 6 sweep).
  return withinDeadline(deps.watchDeadlineMs ?? WATCH_DEADLINE_MS, (signal) =>
    deps.onDaemon(false, (client) =>
      client.instruction('core.publication.comment.poll', {}, { signal }),
    ),
  ).then(
    () => undefined,
    () => undefined,
  );
}

const EVENTS_KEY = 'publication-comments:events';
const RELAY_RETRY_MS = 30_000;

export interface PublicationCommentRelayDeps {
  readonly session: () => Promise<ElectronDaemonSession<ElectronDaemonClient>>;
  /** The signed-in account the stream names; none when signed out. */
  readonly account: () => Promise<string | undefined>;
  /** Calls `listener` on every sign-in, sign-out or account switch. */
  readonly onAccountChange: (listener: () => void) => () => void;
  readonly retryMs?: number;
}

/**
 * The account comments are read as: the signed-in account id, or none when
 * signed out. A read that failed throws, so the relay retries the stream
 * instead of opening it as signed out (review 3). A credential stored without
 * an account id (a legacy key sign-in) is never read as signed out either: it
 * is refreshed once through `refresh`, the periodic cycle's single-flight
 * account refresh, and still without an id the read is a retryable
 * unavailable (review 7).
 */
export function relayAccountOf(
  read: () => Promise<CanopyCloudAccountReadResult>,
  refresh: () => Promise<unknown>,
  retry: CanopyRetryDirective = { kind: 'same_request' },
): () => Promise<string | undefined> {
  return async (): Promise<string | undefined> => {
    const first = await read();
    const id = signedInAccountIdOf(first);
    if (id !== undefined || !holdsCredential(first)) return id;
    await Promise.resolve()
      .then(() => refresh())
      .catch(() => undefined);
    const after = signedInAccountIdOf(await read());
    if (after !== undefined) return after;
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'Your cloud account is still being checked. Try again.',
      retry,
    });
  };
}

/** Whether a read found a stored credential, whatever its account id. */
function holdsCredential(read: CanopyCloudAccountReadResult): boolean {
  return read.status === 'ok' && (read.entry?.apiKey.trim().length ?? 0) > 0;
}

/** Main's account refresh, the one its startup and periodic cycle run. */
function refreshCommentAccount(): Promise<unknown> {
  return import('../ipc/settings').then((module) =>
    module.refreshCanopyCloudAccountWithOutcome(),
  );
}

/**
 * Relays the daemon's comment events to `emit` until the returned stop is
 * called. The stream reopens on every new daemon lease, and a session that
 * cannot be opened or closes is retried, so a daemon restart loses only the
 * events polled while it was down (the list reads the state).
 */
export function startPublicationCommentRelay(
  emit: (event: PublicationCommentEvent) => void,
  deps: PublicationCommentRelayDeps = {
    session: getIntegrationCredentialSession,
    account: COMMENT_ACCOUNT,
    onAccountChange: (listener) =>
      subscribeCanopyCloudAccountChanges(() => {
        listener();
      }),
  },
): () => void {
  let stopped = false;
  let stream: AbortController | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let unregister: (() => void) | null = null;
  let current: ElectronDaemonClient | null = null;
  // Streams opened so far: a retry that finds a newer one backs off.
  let opens = 0;

  // The stream names the signed-in account, so the daemon polls only for it
  // and only while this relay listens (review 2).
  const open = (client: ElectronDaemonClient): void => {
    stream?.abort();
    if (stopped) return;
    // A replacement stream (lease recovery, an account change) supersedes
    // any retry an earlier stream armed: that retry would only abort this
    // one and drop a frame in flight on it (review 12).
    if (retry) clearTimeout(retry);
    retry = null;
    opens += 1;
    current = client;
    const controller = new AbortController();
    stream = controller;
    void (async (): Promise<void> => {
      try {
        const account = await deps.account();
        if (controller.signal.aborted) return;
        const handle = await client.openStream(
          'core.publication.comment.events',
          {},
          {
            signal: controller.signal,
            ...(account
              ? { metadata: { expectedCloudAccountId: account } }
              : {}),
          },
        );
        // Every handle this relay opened is closed exactly once: the
        // connection counts each close as a stream gone (review 6). Every
        // exit aborts the controller (a new lease, an account change, stop,
        // or the reopen below after a stream ends or fails), and the
        // listener closes the handle then. Superseded while it opened, the
        // listener would never fire, so it is closed here.
        if (controller.signal.aborted) {
          handle.close();
          return;
        }
        controller.signal.addEventListener('abort', () => handle.close(), {
          once: true,
        });
        for await (const frame of handle.frames)
          // A frame dequeued after an account change or a new lease aborted
          // the stream was read for the account before: it is dropped
          // (review 8).
          if (frame.kind === 'item' && !controller.signal.aborted)
            emit(frame.item);
      } catch {
        // Unreachable or replaced: the lease reopens it, or the retry does.
      } finally {
        // A stream that failed to open or ended while still current is
        // opened again, since its lease may never change (review 1).
        if (stream === controller && !controller.signal.aborted && !stopped) {
          controller.abort();
          stream = null;
          schedule();
        }
      }
    })();
  };

  const schedule = (): void => {
    if (stopped || retry) return;
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, deps.retryMs ?? RELAY_RETRY_MS);
    retry.unref?.();
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    const seen = opens;
    let session: ElectronDaemonSession<ElectronDaemonClient>;
    try {
      session = await deps.session();
    } catch {
      schedule();
      return;
    }
    if (stopped) return;
    // Lease recovery installed a newer stream while this retry acquired a
    // session: it stands (review 12).
    if (opens !== seen) return;
    unregister?.();
    unregister = session.lease.register(EVENTS_KEY, (_lease, connected) => {
      open(connected);
    });
    // The abort retry first: a cached session may be reconnecting, and its
    // client getter throws until the new lease lands (review 2).
    session.signal.addEventListener('abort', schedule, { once: true });
    if (session.signal.aborted) {
      schedule();
      return;
    }
    let client: ElectronDaemonClient;
    try {
      client = session.client;
    } catch {
      schedule();
      return;
    }
    open(client);
  };

  // A sign-in, sign-out or switch reopens the stream under the account now.
  const offAccount = deps.onAccountChange(() => {
    if (current) open(current);
  });

  void connect();
  return (): void => {
    stopped = true;
    offAccount();
    if (retry) clearTimeout(retry);
    retry = null;
    unregister?.();
    unregister = null;
    stream?.abort();
    stream = null;
  };
}

/**
 * Dispatcher bindings for `core.publication.comment.*` on the desktop runtime
 * (CAN-9907): every operation forwards directly to core-daemon through this
 * route module, with no in-process comment writer or local registry.
 */
export interface DaemonPublicationCommentHandlers {
  queries: Pick<
    CanopyDispatcherHandlerMap<DesktopQueryDefinitions>,
    'core.publication.comment.list'
  >;
  instructions: Pick<
    CanopyDispatcherInstructionHandlerMap<DesktopInstructionDefinitions>,
    | 'core.publication.comment.markSeen'
    | 'core.publication.comment.create'
    | 'core.publication.comment.reply'
    | 'core.publication.comment.update'
  >;
  /** Cancels any write or mark not yet sent. */
  close(): Promise<void>;
}

/** The daemon routes the desktop dispatcher bindings forward to; tests replace them. */
export interface DaemonPublicationCommentHandlerRoutes {
  readonly list: typeof listPublicationComments;
  readonly markSeen: typeof markPublicationCommentsSeen;
  readonly write: typeof sendPublicationCommentWrite;
}

export function createDaemonPublicationCommentHandlers(
  routes: DaemonPublicationCommentHandlerRoutes = {
    list: listPublicationComments,
    markSeen: markPublicationCommentsSeen,
    write: sendPublicationCommentWrite,
  },
): DaemonPublicationCommentHandlers {
  const closing = new AbortController();
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    inFlight.add(work);
    const release = (): void => {
      inFlight.delete(work);
    };
    void work.then(release, release);
    return work;
  };
  const isCancelled = (signal: AbortSignal): boolean =>
    (signal.aborted && signal.reason !== 'deadline') || closing.signal.aborted;
  const forwardWrite = (
    write: PublicationCommentWrite,
    context: CanopyHandlerContext,
  ): Promise<PublicationCommentMutationResult> => {
    if (isCancelled(context.signal))
      return Promise.reject(
        new CanopyOperationError({
          kind: 'cancelled',
          message: 'The comment was cancelled before it was sent.',
          retry: { kind: 'never' },
        }),
      );
    const signal =
      context.signal.aborted && context.signal.reason === 'deadline'
        ? closing.signal
        : AbortSignal.any([context.signal, closing.signal]);
    return track(
      routes.write(write, {
        idempotencyKey: context.metadata.idempotencyKey ?? randomUUID(),
        signal,
      }),
    );
  };

  return {
    close: async (): Promise<void> => {
      closing.abort('shutdown');
      await Promise.allSettled([...inFlight]);
    },
    queries: {
      'core.publication.comment.list': (params, context) =>
        routes.list(params, {
          signal: context.signal,
          ...(context.metadata.deadlineAt
            ? { deadlineAt: context.metadata.deadlineAt }
            : {}),
        }),
    },
    instructions: {
      'core.publication.comment.create': (params, context) =>
        forwardWrite(
          { name: 'core.publication.comment.create', params },
          context,
        ),
      'core.publication.comment.reply': (params, context) =>
        forwardWrite(
          { name: 'core.publication.comment.reply', params },
          context,
        ),
      'core.publication.comment.update': (params, context) =>
        forwardWrite(
          { name: 'core.publication.comment.update', params },
          context,
        ),
      'core.publication.comment.markSeen': (params, context) => {
        const cancelled = (): CanopyOperationError | null =>
          isCancelled(context.signal)
            ? new CanopyOperationError({
                kind: 'cancelled',
                message: 'The mark was cancelled.',
                retry: { kind: 'never' },
              })
            : null;
        const refused = cancelled();
        if (refused) return Promise.reject(refused);
        // Checked again once the session is held, just before it is sent.
        return track(
          routes.markSeen(params, {
            idempotencyKey: context.metadata.idempotencyKey ?? randomUUID(),
            beforeSend: () => {
              const late = cancelled();
              if (late) throw late;
            },
          }),
        );
      },
    },
  };
}
