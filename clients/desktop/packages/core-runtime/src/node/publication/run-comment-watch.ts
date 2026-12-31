import { randomUUID } from 'node:crypto';
import {
  CORE_PUBLICATION_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_QUERY_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_STREAM_DEFINITIONS,
  CORE_PUBLICATION_COMMENT_WATCH_INSTRUCTION_DEFINITIONS,
  PUBLICATION_SHARE_ERROR_CODES,
  SharedRunCommentDetailSchema,
  type CanopyErrorKind,
  type CanopyErrorPayload,
  type CanopyRetryDirective,
  type PublicationCommentEvent,
  type PublicationCommentListResult,
  type PublicationRunUnshareResult,
  type SharedRunCommentState,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { CloudAccountRequestPort } from '../cloud-account/request-port';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import {
  sharedRunIdempotencyKey,
  type SharedRunCommentTarget,
} from './run-comment-keys';
import {
  countUnreadComments,
  type SharedRunCommentEntry,
  type SharedRunCommentRegistry,
} from './run-comment-registry';
import { commentStateOf, validatedMessage } from './run-comment-writes';

/*
 * The shared-run comment watch on core-daemon (CAN-10301 A2): the daemon is
 * the single writer of the comments registry, polls the watched runs through
 * the CAN-6997 Cloud account request port, and streams each change as
 * `core.publication.comment.events`, which Electron main relays to its
 * windows as runs:comments:updated. `list` reads a chat's comments and its
 * seen marker; `markSeen` advances that marker. The poll keeps main's former
 * poller's shape: slow by design, a bounded rotating window per tick, and a
 * run the Cloud no longer has (404 or 410) stops being watched.
 */

/** Slow by design: comments are a review-loop signal, not a live channel. */
export const COMMENT_POLL_INTERVAL_MS = 5 * 60_000;
/** Runs polled per tick, so a heavy sharer cannot flood the Cloud. */
export const MAX_RUNS_PER_TICK = 20;
/** Minimum spacing between requested (focus) polls. */
export const POLL_REQUEST_THROTTLE_MS = 60_000;
/** How long a run whose reply was unreadable is left alone, first. */
export const UNREADABLE_RUN_BACKOFF_MS = 60 * 60_000;
/** The longest such a run is left alone. */
export const UNREADABLE_RUN_BACKOFF_MAX_MS = 24 * 60 * 60_000;

/**
 * Runs whose reply the request port refused as unreadable: over its 5 MiB
 * cap (a Known limit, CAN-10309) or not JSON. Each is left alone for an hour,
 * doubling to a day, and logged once; its badge state is never touched, and
 * the other runs poll on (review 2).
 */
export interface UnreadableRunBackoff {
  blocked(externalId: string): boolean;
  hit(chat: SharedRunCommentTarget, externalId: string): void;
  clear(externalId: string): void;
}

export function createUnreadableRunBackoff(
  now: () => number,
  report: ((failure: CommentPollFailure) => void) | undefined,
): UnreadableRunBackoff {
  const runs = new Map<string, { until: number; delayMs: number }>();
  return {
    blocked: (externalId) => {
      const run = runs.get(externalId);
      return run !== undefined && now() < run.until;
    },
    hit: (chat, externalId) => {
      const previous = runs.get(externalId);
      const delayMs = previous
        ? Math.min(previous.delayMs * 2, UNREADABLE_RUN_BACKOFF_MAX_MS)
        : UNREADABLE_RUN_BACKOFF_MS;
      runs.set(externalId, { until: now() + delayMs, delayMs });
      // The port does not say how large the reply was, only that it was
      // refused: the cap is named instead.
      if (!previous)
        report?.({
          chat,
          error:
            'reply unreadable (over the 5 MiB response cap, or not JSON): left alone, backing off',
        });
    },
    clear: (externalId) => {
      runs.delete(externalId);
    },
  };
}
/** markSeen writes one module holds at once, timed-out ones included. */
const MAX_PENDING_MARKS = 512;

const RUN_COMMENTS_CAPABILITY = 'run-comments-v1';
/** Hosted run CRUD, which the unshare's delete needs. */
const RUNS_CAPABILITY = 'runs-crud-v1';
/** How long an unshare waits to drop its watch, as main's unwatch did. */
export const UNSHARE_UNWATCH_BUDGET_MS = 10_000;

const NEVER: CanopyRetryDirective = { kind: 'never' };
const SAME_REQUEST: CanopyRetryDirective = { kind: 'same_request' };
const SAME_KEY: CanopyRetryDirective = { kind: 'same_idempotency_key' };
const REFRESH: CanopyRetryDirective = {
  kind: 'after_refresh',
  resource: 'core.publication.comment.list',
};

function operationError(
  kind: CanopyErrorKind,
  message: string,
  retry: CanopyRetryDirective,
  code?: CanopyErrorPayload['code'],
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: message.slice(0, 4_096),
    retry,
    ...(code ? { code } : {}),
  });
}

/** A poll failure worth a diagnostic: the badge lags until a later tick. */
export interface CommentPollFailure {
  readonly chat: SharedRunCommentTarget;
  readonly error: string;
}

export interface PublicationCommentWatchPorts {
  readonly requests: CloudAccountRequestPort;
  /** `/api/v1/{apiNamespace}`: the hosted runs routes sit under it. */
  readonly apiPrefix: string;
  /**
   * As the writes' port: null when the account holds no capability list, or
   * the answer is unknown (a failed refresh). With `account`, the answer is
   * for that account only: another held account answers null, with no
   * refresh under its key (review 9).
   */
  supports(capability: string, account?: string): Promise<boolean | null>;
  /**
   * The hosted run id in the chat's committed share metadata, or null when
   * the chat is not shared. Throws `capability_unavailable` for a chat scope
   * this daemon does not serve.
   */
  sharedRun(chat: SharedRunCommentTarget): Promise<string | null>;
  readonly registry: SharedRunCommentRegistry;
  readonly reportPollFailure?: (failure: CommentPollFailure) => void;
  readonly now?: () => number;
  readonly intervalMs?: number;
  /** Called once each poll pass ends, whatever it found. */
  readonly onPollSettled?: () => void;
}

/** What one poll of a run found. */
type PollOutcome =
  | { readonly kind: 'detail'; readonly body: unknown }
  // The Cloud no longer has the run, or this account lost it.
  | { readonly kind: 'gone' }
  // No account to poll with: the whole tick stops, quietly.
  | { readonly kind: 'halt' }
  // The reply could not be read: over the cap, or not JSON.
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'failed'; readonly error: string };

export interface CommentWatchPoller {
  start(): void;
  stop(): void;
  /** One pass; never throws. */
  pollOnce(): Promise<void>;
  /** A throttled early pass: false when one ran recently or is running. */
  request(): boolean;
  /**
   * A desktop relay's listener, under the account it names. The poll runs only
   * while relays are listening under one account, and reads as that account.
   */
  subscribe(
    listener: (event: PublicationCommentEvent) => void,
    account: string | undefined,
  ): () => void;
}

/**
 * The run's comments-only reply (CAN-10309): its messages, threads, revision
 * and viewer, never its diff or transcript, so a large run stays under the
 * request port's 5 MiB cap. An older Cloud ignores the query.
 */
function runCommentsPath(apiPrefix: string, externalId: string): string {
  return `${apiPrefix}/runs/${encodeURIComponent(externalId)}?view=comments`;
}

export function createCommentWatchPoller(
  ports: PublicationCommentWatchPorts,
  backoff: UnreadableRunBackoff = createUnreadableRunBackoff(
    ports.now ?? ((): number => Date.now()),
    ports.reportPollFailure,
  ),
): CommentWatchPoller {
  const now = ports.now ?? ((): number => Date.now());
  const listeners = new Map<
    (event: PublicationCommentEvent) => void,
    string | undefined
  >();
  // The account every listening relay names, or none: no relay listening,
  // one naming no account (signed out), or two that disagree. Without it the
  // poll waits, so nothing polled goes unheard, and a signed-out desktop's
  // key is never used (review 2).
  const boundAccount = (): string | undefined => {
    const accounts = new Set(listeners.values());
    if (accounts.size !== 1) return undefined;
    const [only] = accounts;
    return only;
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let lastRequestAt = Number.NEGATIVE_INFINITY;

  const fetchRun = async (
    externalId: string,
    account: string,
  ): Promise<PollOutcome> => {
    const result = await ports.requests.request({
      audience: {
        operation: 'core.publication.comment.events',
        key: randomUUID(),
      },
      path: runCommentsPath(ports.apiPrefix, externalId),
      expectedAccountId: account,
      requireValidated401: true,
    });
    if (result.kind === 'refused') {
      switch (result.reason) {
        case 'inactive':
        case 'no_cloud':
        case 'signed_out':
        case 'session_expired':
        case 'rejected':
        case 'account_mismatch':
        case 'revoked':
          return { kind: 'halt' };
        case 'invalid_response':
          return { kind: 'unreadable' };
        default:
          return { kind: 'failed', error: `request refused: ${result.reason}` };
      }
    }
    // A gateway's 404 is not the Cloud's: only its JSON refusal drops a run.
    if (
      (result.status === 404 || result.status === 410) &&
      validatedMessage(result.body) !== undefined
    )
      return { kind: 'gone' };
    if (result.status < 200 || result.status > 299)
      return { kind: 'failed', error: `status ${result.status}` };
    return { kind: 'detail', body: result.body };
  };

  /** Sends an event only to the listeners bound to the account it was read as. */
  const emit = (event: PublicationCommentEvent, account: string): void => {
    for (const [listener, bound] of Array.from(listeners.entries()))
      if (bound === account) listener(event);
  };

  const pollEntry = async (
    entry: SharedRunCommentEntry,
    account: string,
  ): Promise<boolean> => {
    if (backoff.blocked(entry.externalId)) return true;
    // The account's last listener may have gone while the tick waited: no
    // hosted read under a key it no longer holds (review 11).
    if (boundAccount() !== account) return false;
    const outcome = await fetchRun(entry.externalId, account);
    // The account switched during the fetch: nothing read as the old one is
    // recorded, and the tick ends (review 2).
    if (boundAccount() !== account) return false;
    switch (outcome.kind) {
      case 'halt':
        return false;
      case 'gone':
        // Dropped only while the account it was read as is still bound,
        // checked just before the write (review 4).
        await ports.registry.unregister(
          entry,
          () => boundAccount() === account,
        );
        return true;
      case 'failed':
        ports.reportPollFailure?.({ chat: entry, error: outcome.error });
        return true;
      case 'unreadable':
        backoff.hit(entry, entry.externalId);
        return true;
      case 'detail':
        break;
    }
    const parsed = SharedRunCommentDetailSchema.safeParse(outcome.body);
    if (!parsed.success) {
      ports.reportPollFailure?.({
        chat: entry,
        error: 'reply is not a run',
      });
      return true;
    }
    const detail = parsed.data;
    backoff.clear(entry.externalId);
    if (detail.commentRevision <= entry.lastPolledCommentRevision) return true;
    const { unreadCount, ownCommentsOnly } = countUnreadComments(detail, entry);
    // Committed only while the account the run was read as is still bound,
    // checked just before the file is replaced: a switch while the write
    // waited or ran records nothing (reviews 3 and 4).
    const updated = await ports.registry.recordPolled(
      entry,
      {
        externalId: entry.externalId,
        commentRevision: detail.commentRevision,
        unreadCount,
      },
      () => boundAccount() === account,
    );
    if (!updated) return false;
    // Decide from the row as it is now: a markSeen that landed during the
    // fetch must not relight the badge it just cleared.
    if (detail.commentRevision <= updated.lastSeenCommentRevision) return true;
    emit(
      {
        projectId: entry.projectId,
        worktreeId: entry.worktreeId,
        chatId: entry.chatId,
        externalId: entry.externalId,
        commentRevision: detail.commentRevision,
        lastSeenCommentRevision: updated.lastSeenCommentRevision,
        unreadCommentCount: updated.unreadCommentCount,
        ownCommentsOnly,
      },
      account,
    );
    return true;
  };

  const pollOnce = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const account = boundAccount();
      if (account === undefined) return;
      // Cheapest gate first: nothing watched means no capability read.
      if (!(await ports.registry.hasEntries())) return;
      // Then a Cloud without comments skips the tick and its cursor advance.
      if ((await ports.supports(RUN_COMMENTS_CAPABILITY, account)) === false)
        return;
      const window = await ports.registry.claimWindow(MAX_RUNS_PER_TICK);
      for (const entry of window) {
        let more: boolean;
        try {
          more = await pollEntry(entry, account);
        } catch (error) {
          ports.reportPollFailure?.({
            chat: entry,
            error: error instanceof Error ? error.message : String(error),
          });
          more = true;
        }
        if (!more) return;
      }
    } catch {
      // A registry read degrades to empty and a write failure ends the tick;
      // the next tick retries. A background poll never throws.
    } finally {
      running = false;
      ports.onPollSettled?.();
    }
  };

  return {
    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        void pollOnce();
      }, ports.intervalMs ?? COMMENT_POLL_INTERVAL_MS);
      // A pending poll never keeps the daemon alive.
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
      listeners.clear();
    },
    pollOnce,
    request(): boolean {
      const at = now();
      if (running || at - lastRequestAt < POLL_REQUEST_THROTTLE_MS)
        return false;
      lastRequestAt = at;
      void pollOnce();
      return true;
    },
    subscribe(listener, account): () => void {
      listeners.set(listener, account);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

function notWatched(): CanopyOperationError {
  return operationError(
    'not_found',
    'This shared run is not watched for comments.',
    NEVER,
    PUBLICATION_SHARE_ERROR_CODES.NOT_FOUND,
  );
}

function keyReused(): CanopyOperationError {
  return operationError(
    'conflict',
    'This idempotency key was used with other parameters.',
    NEVER,
  );
}

/**
 * `core.publication.comment.list`, `.markSeen`, `.watch`, `.unwatch`,
 * `.poll` and `.events` over one registry and one poller, and
 * `core.publication.run.unshare`, which ends the run's watch as it deletes it.
 */
export function createCorePublicationCommentWatchModule(
  ports: PublicationCommentWatchPorts,
): RuntimeModule {
  const backoff = createUnreadableRunBackoff(
    ports.now ?? ((): number => Date.now()),
    ports.reportPollFailure,
  );
  const poller = createCommentWatchPoller(ports, backoff);

  const expectedAccount = (
    context: CanopyHandlerContext,
  ): { expectedAccountId?: string } => {
    const raw = context.metadata.expectedCloudAccountId?.trim();
    return raw ? { expectedAccountId: raw } : {};
  };

  /** The run's comments now, as one hosted read; null when signed out. */
  const readComments = async (
    chat: SharedRunCommentTarget,
    externalId: string,
    context: CanopyHandlerContext,
  ): Promise<SharedRunCommentState | null> => {
    // A run whose reply was unreadable reads as no comments, quietly.
    if (backoff.blocked(externalId)) return null;
    const result = await ports.requests.request({
      audience: {
        operation: 'core.publication.comment.list',
        key: randomUUID(),
      },
      path: runCommentsPath(ports.apiPrefix, externalId),
      ...expectedAccount(context),
      requireValidated401: true,
      signal: context.signal,
    });
    if (result.kind === 'refused') {
      switch (result.reason) {
        // No account: "no comments", so a signed-out chat UI never breaks.
        case 'inactive':
        case 'no_cloud':
          return null;
        // This list names an account the daemon doesn't hold yet (its
        // credential is still arriving after a sign-in): retry, never "no
        // comments" (review 11).
        case 'signed_out':
          throw operationError(
            'unavailable',
            'The background service is still signing in to your cloud account. Try again.',
            { kind: 'same_request' },
          );
        case 'invalid_response':
          backoff.hit(chat, externalId);
          return null;
        case 'session_expired':
        case 'rejected':
          throw operationError(
            'unauthenticated',
            validatedMessage(result.body) ??
              'The cloud account is not signed in.',
            REFRESH,
          );
        case 'account_mismatch':
          throw operationError(
            'failed_precondition',
            "The background service's cloud account is not the signed-in account.",
            REFRESH,
          );
        case 'audience':
        case 'path':
        case 'invalid_request':
          throw operationError(
            'internal',
            'The shared run could not be read.',
            NEVER,
          );
        default:
          throw operationError(
            'unavailable',
            'The shared run could not be read.',
            SAME_REQUEST,
          );
      }
    }
    if (result.status === 404 && validatedMessage(result.body) !== undefined)
      // Hosted answers a lost grant and a missing run with the same 404.
      throw operationError(
        'not_found',
        validatedMessage(result.body) ?? 'The shared run was not found.',
        NEVER,
      );
    const comments =
      result.status >= 200 && result.status <= 299
        ? commentStateOf(result.body)
        : undefined;
    if (!comments)
      throw operationError(
        'unavailable',
        'The shared run could not be read.',
        SAME_REQUEST,
      );
    return comments;
  };

  const list = async (
    params: SharedRunCommentTarget,
    context: CanopyHandlerContext,
  ): Promise<PublicationCommentListResult> => {
    const entry = await ports.registry.find(params);
    const lastSeenCommentRevision = entry?.lastSeenCommentRevision ?? 0;
    let externalId: string | null;
    try {
      externalId = await ports.sharedRun(params);
    } catch (error) {
      // A scope this daemon does not serve reads as "no comments", as a
      // Cloud without comment routes does (a Known limit, CAN-10301).
      if (
        error instanceof CanopyOperationError &&
        error.payload.kind === 'capability_unavailable'
      )
        return { comments: null, lastSeenCommentRevision };
      throw error;
    }
    if (!externalId) return { comments: null, lastSeenCommentRevision };
    const expectedAccountId = context.metadata.expectedCloudAccountId;
    // A list naming no account makes no hosted request, a capability
    // refresh included; a named one is checked for that account (review 9).
    if (
      expectedAccountId !== undefined &&
      (await ports.supports(RUN_COMMENTS_CAPABILITY, expectedAccountId)) ===
        false
    )
      return { comments: null, lastSeenCommentRevision };
    // Backfill a run shared before comments shipped, best effort: a failed
    // write must never turn "show me the comments" into an error. A chat
    // that watches another run keeps it: sharing watches the new run, and
    // this call's run may be the stale one (review 4). A run the row does
    // not name starts unseen.
    const watched = entry?.externalId === externalId;
    if (!entry)
      await ports.registry
        .register({ ...params, externalId }, { ifUnwatched: true })
        .catch(() => undefined);
    const seen = watched ? lastSeenCommentRevision : 0;
    // No account named: no hosted read, so a key the daemon still holds
    // while a sign-out settles never answers for a signed-out desktop.
    if (expectedAccountId === undefined)
      return { comments: null, lastSeenCommentRevision: seen };
    return {
      comments: await readComments(params, externalId, context),
      lastSeenCommentRevision: seen,
    };
  };

  // Only a failure that offers a retry may run again under its key.
  const marks = new KeyedOutcomes<{
    seenRevision: number;
    unreadCount: number;
  }>({
    reusedError: keyReused,
    forget: (error): boolean =>
      error instanceof CanopyOperationError &&
      error.payload.retry.kind !== 'never',
    max: 2 * MAX_PENDING_MARKS,
  });
  let pending = 0;

  const markSeen = (
    params: {
      publicationId: string;
      throughRevision: number;
      externalId?: string;
    },
    context: CanopyHandlerContext,
  ): Promise<{ seenRevision: number; unreadCount: number }> =>
    marks.run(context, params, async () => {
      // A deadline frees the call but not its queued write: bound them.
      if (pending >= MAX_PENDING_MARKS)
        throw operationError(
          'unavailable',
          'Too many comment marks are waiting. Try again.',
          SAME_KEY,
        );
      pending += 1;
      try {
        const updated = await ports.registry.markSeen(
          params.publicationId,
          params.throughRevision,
          () => {
            // A cancelled call writes nothing; a deadline only means the
            // caller stopped waiting, so the mark still lands.
            if (context.signal.aborted && context.signal.reason !== 'deadline')
              throw operationError(
                'cancelled',
                'The mark was cancelled before it was written.',
                NEVER,
              );
          },
          params.externalId,
        );
        if (!updated) throw notWatched();
        return {
          seenRevision: updated.lastSeenCommentRevision,
          unreadCount: updated.unreadCommentCount,
        };
      } finally {
        pending -= 1;
      }
    });

  /**
   * `core.publication.run.unshare` (CAN-9910): the hosted run is hard-deleted
   * by the chat's clientLocalRunId (never a stored externalId, which can be
   * stale), as the account the caller names, then the chat stops being
   * watched. The Cloud answers a missing run and one this account may not
   * delete with the same 404, which is `unshared: false`, so a chat unshared
   * from another device still converges.
   *
   * Nothing is sent for a caller that names no account, a Cloud whose run
   * CRUD is not confirmed (`runs-crud-v1` must be listed, as main's client
   * required, so a proxy's 404 never reads as an unshare), or a call that
   * ended first. A failure before the send may be retried as is. One after
   * it is never retried: the delete may have landed, and a re-share reuses
   * the chat's clientLocalRunId, so a blind retry could delete the new run.
   */
  const unshareRun = async (
    params: SharedRunCommentTarget,
    context: CanopyHandlerContext,
  ): Promise<PublicationRunUnshareResult> => {
    const { expectedAccountId } = expectedAccount(context);
    if (expectedAccountId === undefined)
      throw operationError(
        'failed_precondition',
        'An unshare must name the signed-in cloud account.',
        NEVER,
      );
    // A deadline could end a delete that may have landed as a retryable
    // deadline_exceeded, and a re-share reuses the run key. Main sends none.
    if (context.metadata.deadlineAt !== undefined)
      throw operationError(
        'invalid_argument',
        'An unshare takes no deadline.',
        NEVER,
      );
    const supported = await ports.supports(RUNS_CAPABILITY, expectedAccountId);
    if (supported === false)
      throw operationError(
        'capability_unavailable',
        'This server does not support shared runs.',
        NEVER,
      );
    if (supported !== true)
      throw operationError(
        'unavailable',
        'Shared runs could not be confirmed on this server. Try again.',
        SAME_REQUEST,
      );
    if (context.signal.aborted)
      throw operationError(
        'cancelled',
        'The unshare was cancelled before it was sent.',
        NEVER,
      );
    const clientLocalRunId = sharedRunIdempotencyKey(
      params.projectId,
      params.worktreeId,
      params.chatId,
    );
    // The row as the delete found it: cleanup drops only this watch, never
    // one a concurrent share installed meanwhile.
    const watchedBefore = await ports.registry.find(params).catch(() => null);
    const result = await ports.requests.request({
      audience: {
        operation: 'core.publication.run.unshare',
        key: randomUUID(),
      },
      method: 'DELETE',
      path: `${ports.apiPrefix}/runs/${encodeURIComponent(clientLocalRunId)}`,
      expectedAccountId,
      requireValidated401: true,
      signal: context.signal,
    });
    const uncertain = (): CanopyOperationError =>
      operationError(
        'unavailable',
        'The run may already be unshared. Reload before trying again.',
        NEVER,
      );
    let unshared: boolean;
    if (result.kind === 'refused') {
      switch (result.reason) {
        case 'inactive':
        case 'no_cloud':
          throw operationError(
            'capability_unavailable',
            'The background service has no cloud account for shared runs.',
            NEVER,
          );
        // Custody is still catching up with a sign-in: nothing was sent.
        case 'signed_out':
          throw operationError(
            'unavailable',
            'The background service is still signing in to your cloud account. Try again.',
            SAME_REQUEST,
          );
        // Custody could not be read or moved: nothing was sent.
        case 'unavailable':
        case 'stale':
        case 'source_failed':
          throw operationError(
            'unavailable',
            'The cloud account is unavailable. Try again.',
            SAME_REQUEST,
          );
        // Before the send, or the Cloud's own 401: nothing was deleted.
        case 'session_expired':
        case 'rejected':
          throw operationError(
            'unauthenticated',
            validatedMessage(result.body) ??
              'The cloud account is not signed in.',
            REFRESH,
          );
        case 'account_mismatch':
          throw operationError(
            'failed_precondition',
            "The background service's cloud account is not the signed-in account.",
            REFRESH,
          );
        case 'audience':
        case 'path':
        case 'invalid_request':
          throw operationError(
            'internal',
            'The unshare request could not be sent.',
            NEVER,
          );
        // `revoked`, `unreachable`, `invalid_response`: the request may have
        // reached the Cloud.
        default:
          throw uncertain();
      }
    }
    // A gateway's 404 is not the Cloud's: only its JSON refusal means gone.
    const refusedWith = validatedMessage(result.body);
    if (result.status === 404 && refusedWith !== undefined) {
      unshared = false;
    } else if (
      (result.status === 400 || result.status === 403) &&
      refusedWith !== undefined
    ) {
      // The Cloud's own refusal: nothing was deleted.
      throw operationError(
        result.status === 400 ? 'invalid_argument' : 'permission_denied',
        refusedWith,
        NEVER,
      );
    } else if (result.status < 200 || result.status > 299) {
      throw uncertain();
    } else {
      const answered: unknown =
        typeof result.body === 'object' &&
        result.body !== null &&
        !Array.isArray(result.body)
          ? Reflect.get(result.body, 'unshared')
          : undefined;
      if (typeof answered !== 'boolean') throw uncertain();
      unshared = answered;
    }
    await dropWatchAfterUnshare(params, watchedBefore?.externalId ?? null);
    return { unshared };
  };

  /**
   * The threads cascaded away with the run, so its watch goes too: only the
   * run the delete found watched, compared in the registry's own serialized
   * update, never a run a concurrent share watched since. Nothing watched
   * before the delete means nothing to drop. Best effort and bounded, as
   * main's unwatch was: the unshare is already done, and a row left behind
   * is dropped by its next poll (404).
   */
  const dropWatchAfterUnshare = async (
    chat: SharedRunCommentTarget,
    externalIdBefore: string | null,
  ): Promise<void> => {
    if (externalIdBefore === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, UNSHARE_UNWATCH_BUDGET_MS);
      timer.unref?.();
    });
    const drop = ports.registry
      .unregister(chat, undefined, externalIdBefore)
      .then(
        () => undefined,
        () => undefined,
      );
    await Promise.race([drop, bounded]);
    clearTimeout(timer);
  };

  return defineRuntimeModule({
    name: 'core.publication.comment.watch',
    plane: 'core',
    services: [
      {
        name: 'core.publication.comment.watch',
        plane: 'core',
        start: (): void => poller.start(),
        stop: { 4: (): void => poller.stop() },
      },
    ],
    definitions: {
      queries: CORE_PUBLICATION_COMMENT_QUERY_DEFINITIONS,
      instructions: {
        ...CORE_PUBLICATION_COMMENT_INSTRUCTION_DEFINITIONS,
        ...CORE_PUBLICATION_COMMENT_WATCH_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_PUBLICATION_COMMENT_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.publication.comment.list': (params, context) =>
          list(params, context),
      },
      instructions: {
        'core.publication.comment.markSeen': (params, context) =>
          markSeen(params, context),
        'core.publication.comment.watch': async (
          params,
        ): Promise<{ watched: true }> => {
          await ports.registry.register(params);
          return { watched: true };
        },
        'core.publication.comment.unwatch': async (params) => ({
          removed: await ports.registry.unregister(params),
        }),
        'core.publication.comment.poll': () =>
          Promise.resolve({ started: poller.request() }),
        'core.publication.run.unshare': (params, context) =>
          unshareRun(params, context),
      },
      streams: {
        'core.publication.comment.events': (_params, context, sink) =>
          Promise.resolve(
            poller.subscribe((event) => {
              sink.emit(event);
            }, expectedAccount(context).expectedAccountId),
          ),
      },
    },
  });
}
