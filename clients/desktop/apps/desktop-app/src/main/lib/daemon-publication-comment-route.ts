/// <reference lib="es2021.weakref" />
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
  PublicationRunShareFailureSchema,
  type PublicationRunShareParams,
  type PublicationRunShareResult,
  type PublicationRunUnshareResult,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import {
  classifyError,
  readErrorClassification,
} from '@canopy/protocol/app-errors/classification';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { noteCloudWriteSent } from '../canopy-cloud/cloud-write-tracking';
import { ShareOperationError } from '../sharing/share-operation-result';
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

function signedInAccountIdOf(
  read: CanopyCloudAccountReadResult,
): string | undefined {
  if (read.status !== 'ok')
    throw classifyError(
      new CanopyOperationError(
        {
          kind: 'unavailable',
          message: 'Your cloud account could not be read. Try again.',
          retry: { kind: 'same_idempotency_key' },
        },
        read.error,
      ),
      'external.service_unavailable',
    );
  return read.entry?.account?.id;
}

const landed = new Map<string, WeakRef<ElectronDaemonClient>>();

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

interface Reservation {
  readonly earlier: WeakRef<ElectronDaemonClient> | undefined;
  unsent: boolean;
}
const reservations = new WeakMap<WeakRef<ElectronDaemonClient>, Reservation>();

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
): Promise<PublicationCommentMutationResult> {
  const id = `${write.name}\u0000${request.idempotencyKey}`;
  let expectedCloudAccountId: string | undefined;
  try {
    expectedCloudAccountId = await commentAccountId({
      kind: 'same_idempotency_key',
    });
  } catch (error) {
    if (heldRecord(landed.get(id)) !== undefined) throw sendUncertain(error);
    throw error;
  }
  const prior = heldRecord(landed.get(id));
  if (!expectedCloudAccountId) {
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
  const unpin = (): void => {
    if (!pin) return;
    const reservation = reservations.get(pin);
    if (!reservation) return;
    reservation.unsent = true;
    if (landed.get(id) !== pin) return;
    const held = heldRecord(reservation.earlier);
    if (held) landed.set(id, held);
    else landed.delete(id);
  };
  try {
    const result = await runOnDaemon(true, (client) => {
      const current = landed.get(id);
      if (current !== undefined && current.deref() !== client)
        return Promise.reject(sendUncertain(undefined));
      if (request.signal?.aborted)
        return Promise.reject(
          new CanopyOperationError({
            kind: 'cancelled',
            message: 'The comment was cancelled before it was sent.',
            retry: { kind: 'never' },
          }),
        );
      taker = client;
      pin = new WeakRef(client);
      reservations.set(pin, { earlier: current, unsent: false });
      landed.set(id, pin);
      return send(client, write, {
        metadata,
        ...(request.signal ? { signal: request.signal } : {}),
      });
    });
    if (taker) landed.set(id, new WeakRef(taker));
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
    if (
      daemonUnreachableReason(error) !== null ||
      error.payload.kind === 'cancelled'
    ) {
      landed.set(id, new WeakRef(taker));
      throw sendUncertain(error);
    }
    if (provedUnsent(error)) unpin();
    else landed.set(id, new WeakRef(taker));
    throw error;
  }
}

const WATCH_DEADLINE_MS = 10_000;

function withinDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new Error(`No answer from the daemon within ${WATCH_DEADLINE_MS} ms.`),
      );
    }, WATCH_DEADLINE_MS);
    timer.unref?.();
  });
  return Promise.race([work(controller.signal), expired]).finally(() => {
    clearTimeout(timer);
  });
}

function reportWatchFailure(operation: string, error: unknown): void {
  logMainProcessWarn(`[shared-run-comments] ${operation} failed`, error);
}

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

export async function listPublicationComments(
  chat: SharedRunCommentChatRef,
  request: {
    readonly signal?: AbortSignal;
    readonly deadlineAt?: string;
  } = {},
): Promise<PublicationCommentListResult> {
  let expectedCloudAccountId: string | undefined;
  try {
    expectedCloudAccountId = await commentAccountId();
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
  return runOnDaemon(false, (client) =>
    client.query('core.publication.comment.list', params, {
      ...(expectedCloudAccountId || request.deadlineAt
        ? {
            metadata: {
              ...(expectedCloudAccountId ? { expectedCloudAccountId } : {}),
              ...(request.deadlineAt ? { deadlineAt: request.deadlineAt } : {}),
            },
          }
        : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    }),
  );
}

export function markPublicationCommentsSeen(
  params: PublicationCommentMarkSeenParams,
  request: {
    readonly idempotencyKey: string;
    readonly beforeSend?: () => void;
  },
): Promise<{ seenRevision: number; unreadCount: number }> {
  const { idempotencyKey } = request;
  return runOnDaemon(true, async (client) => {
    request.beforeSend?.();
    return client.instruction('core.publication.comment.markSeen', params, {
      metadata: { idempotencyKey },
    });
  });
}

export function unwatchPublicationComments(
  chat: SharedRunCommentChatRef,
): Promise<boolean> {
  const params = {
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  };
  return withinDeadline((signal) =>
    runOnDaemon(false, (client) =>
      client.instruction('core.publication.comment.unwatch', params, {
        signal,
      }),
    ),
  ).then(
    () => true,
    (error: unknown) => {
      reportWatchFailure('core.publication.comment.unwatch', error);
      return false;
    },
  );
}

function shareFailure(error: unknown, dispatched: boolean): Error {
  if (!(error instanceof CanopyOperationError))
    return error instanceof Error ? error : new Error(String(error));
  const { details, kind, message } = error.payload;
  const parsed = PublicationRunShareFailureSchema.safeParse(
    Reflect.get(Object(details), 'share'),
  );
  if (!parsed.success) {
    if (dispatched && daemonUnreachableReason(error) !== null)
      noteCloudWriteSent();
    return kind === 'capability_unavailable'
      ? new ShareOperationError(
          'unavailable',
          'The background service is an older version, so nothing was shared. Restart the app, then share again.',
        )
      : error;
  }
  const { writeSent, cloud } = parsed.data;
  if (writeSent) noteCloudWriteSent();
  if (!cloud) return new Error(message);
  const failure = new CanopyCloudClientError(
    cloud.code,
    cloud.message,
    cloud.status,
    cloud.serverCode,
    undefined,
    cloud.validated,
    cloud.retryAfterMs,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    cloud.serverReason,
    cloud.requestId,
  );
  failure.failedRead = !writeSent;
  return failure;
}

export async function sharePublicationRun(
  params: PublicationRunShareParams,
  expectedCloudAccountId: string,
  beforeSend: () => Promise<void>,
): Promise<PublicationRunShareResult> {
  let dispatched = false;
  try {
    return await runOnDaemon(false, async (client) => {
      await beforeSend();
      dispatched = true;
      return client.instruction('core.publication.run.share', params, {
        metadata: { expectedCloudAccountId },
      });
    });
  } catch (error) {
    throw shareFailure(error, dispatched);
  }
}

export async function unsharePublicationRun(
  chat: SharedRunCommentChatRef,
  expectedCloudAccountId: string | undefined,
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
    if (!expectedCloudAccountId) throw signedOut();
    return await runOnDaemon(false, async (client) => {
      if ((await commentAccountId()) !== expectedCloudAccountId)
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

const POLL_REQUEST_MIN_MS = 60_000;
let lastPollRequestAt: number | undefined;

export function requestPublicationCommentPoll(): Promise<void> {
  const now = Date.now();
  if (
    lastPollRequestAt !== undefined &&
    now - lastPollRequestAt < POLL_REQUEST_MIN_MS
  )
    return Promise.resolve();
  lastPollRequestAt = now;
  return withinDeadline((signal) =>
    runOnDaemon(false, (client) =>
      client.instruction('core.publication.comment.poll', {}, { signal }),
    ),
  ).then(
    () => undefined,
    () => undefined,
  );
}

const EVENTS_KEY = 'publication-comments:events';
const RELAY_RETRY_MS = 30_000;

export async function commentAccountId(
  retry: CanopyRetryDirective = { kind: 'same_request' },
): Promise<string | undefined> {
  const first = await readCanopyCloudAccountWithStatus();
  const id = signedInAccountIdOf(first);
  if (id !== undefined || !holdsCredential(first)) return id;
  await refreshCommentAccount().catch(() => undefined);
  const after = signedInAccountIdOf(await readCanopyCloudAccountWithStatus());
  if (after !== undefined) return after;
  throw classifyError(
    new CanopyOperationError({
      kind: 'unavailable',
      message: 'Your cloud account is still being checked. Try again.',
      retry,
    }),
    'external.service_unavailable',
  );
}

function holdsCredential(read: CanopyCloudAccountReadResult): boolean {
  return read.status === 'ok' && (read.entry?.apiKey.trim().length ?? 0) > 0;
}

function refreshCommentAccount(): Promise<unknown> {
  return import('../ipc/settings').then((module) =>
    module.refreshCanopyCloudAccountWithOutcome(),
  );
}

export function startPublicationCommentRelay(
  emit: (event: PublicationCommentEvent) => void,
): () => void {
  let stopped = false;
  let stream: AbortController | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let unregister: (() => void) | null = null;
  let current: ElectronDaemonClient | null = null;
  let opens = 0;

  const open = (client: ElectronDaemonClient): void => {
    stream?.abort();
    if (stopped) return;
    if (retry) clearTimeout(retry);
    retry = null;
    opens += 1;
    current = client;
    const controller = new AbortController();
    stream = controller;
    void (async (): Promise<void> => {
      try {
        const account = await commentAccountId();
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
        if (controller.signal.aborted) {
          handle.close();
          return;
        }
        controller.signal.addEventListener('abort', () => handle.close(), {
          once: true,
        });
        for await (const frame of handle.frames)
          if (frame.kind === 'item' && !controller.signal.aborted)
            emit(frame.item);
      } catch {
      } finally {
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
    }, RELAY_RETRY_MS);
    retry.unref?.();
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    const seen = opens;
    let session: ElectronDaemonSession<ElectronDaemonClient>;
    try {
      session = await getIntegrationCredentialSession();
    } catch {
      schedule();
      return;
    }
    if (stopped) return;
    if (opens !== seen) return;
    unregister?.();
    unregister = session.lease.register(EVENTS_KEY, (_lease, connected) => {
      open(connected);
    });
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

  const offAccount = subscribeCanopyCloudAccountChanges(() => {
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
  close(): Promise<void>;
}

export function createDaemonPublicationCommentHandlers(): DaemonPublicationCommentHandlers {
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
      sendPublicationCommentWrite(write, {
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
        listPublicationComments(params, {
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
        return track(
          markPublicationCommentsSeen(params, {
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
