import { CanopyOperationError } from '@canopy/core-runtime';
import {
  PUBLICATION_COMMENT_ERROR_CODES,
  type CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
  type PublicationCommentMutationResult,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  readCanopyCloudAccountWithStatus,
  type CanopyCloudAccountReadResult,
} from './canopy-cloud-account-store';
import { runOnDaemon } from './daemon-integration-credential-seam-route';

/*
 * CAN-10301 (A1): the shared-run comment writes (the runs:comments create,
 * reply and setStatus channels, and the shared_run.comment.* agent actions)
 * go to core-daemon, which sends them to the hosted runs routes with its own
 * Cloud account, bound to main's signed-in account. They ride the
 * integration-credential session, whose desktop peer the daemon grants
 * `core.publication.write` (socket delta 0).
 *
 * Signed in, the daemon is the only writer: a write it declines before
 * sending (`capability_unavailable`: a chat scope it does not serve, a chat
 * store only main migrates, an account it has not provisioned, a capability
 * list that does not name run comments) is a typed, retryable failure, never
 * an in-process write (the daemon-first policy). Signed out, the write runs
 * in process as before, which refuses it for want of an account. A daemon
 * that cannot be reached is a typed, retryable failure; a reply lost or
 * abandoned once the call reached the daemon is an uncertain send, never
 * retried.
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
   * Each key whose write may have landed, with the writer holding its
   * receipt: the daemon connection that took it (a replacement daemon has
   * none), or main's in-process adapter. Unbounded, like both writers' own
   * sent keys.
   */
  readonly landed: Map<string, WeakRef<ElectronDaemonClient> | 'in-process'>;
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

const MAIN_DEPS: PublicationCommentRouteDeps = {
  signedInAccountId: async () =>
    signedInAccountIdOf(await readCanopyCloudAccountWithStatus()),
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
  inProcess: () => Promise<PublicationCommentMutationResult>,
  deps: PublicationCommentRouteDeps = MAIN_DEPS,
): Promise<PublicationCommentMutationResult> {
  const id = `${write.name}\u0000${request.idempotencyKey}`;
  const expectedCloudAccountId = await deps.signedInAccountId();
  // Read after the account read: a same-key call may have dispatched to the
  // daemon meanwhile.
  const prior = deps.landed.get(id);
  if (!expectedCloudAccountId) {
    // Only the daemon holds this key's receipt: never resend it in process.
    if (prior !== undefined && prior !== 'in-process')
      throw sendUncertain(undefined);
    // No account id (signed out, or a credential stored without one): the
    // in-process adapter writes and keeps the receipt.
    deps.landed.set(id, 'in-process');
    return inProcess().catch((error: unknown) => {
      // Refused before anything was sent: the key may go anywhere later.
      if (
        prior === undefined &&
        deps.landed.get(id) === 'in-process' &&
        error instanceof CanopyOperationError &&
        (error.payload.kind === 'unauthenticated' || provedUnsent(error))
      )
        deps.landed.delete(id);
      throw error;
    });
  }
  // Only main's in-process adapter holds this key's receipt.
  if (prior === 'in-process') throw sendUncertain(undefined);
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
      // Only the in-process adapter, or another daemon connection, holds a
      // receipt for a key that may have landed.
      if (
        current === 'in-process' ||
        (current !== undefined && current.deref() !== client)
      )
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
