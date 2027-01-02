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
  type PublicationRunShareParams,
  type PublicationRunShareResult,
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
import { SHARED_RUN_DELETE_BY_ID_CAPABILITY } from '@canopy/protocol/canopy-server';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import {
  sharedRunCommentKey,
  sharedRunIdempotencyKey,
  type SharedRunCommentTarget,
} from './run-comment-keys';
import {
  countUnreadComments,
  isHiddenFrom,
  type SharedRunCommentEntry,
  type SharedRunCommentRegistry,
} from './run-comment-registry';
import { commentStateOf, validatedMessage } from './run-comment-writes';
import { createRunShares, type RunSharePorts } from './run-share';

export const COMMENT_POLL_INTERVAL_MS = 5 * 60_000;
export const MAX_RUNS_PER_TICK = 20;
export const POLL_REQUEST_THROTTLE_MS = 60_000;
export const DELETED_CHAT_CONFIRM_MS = 60_000;
export const UNREADABLE_RUN_BACKOFF_MS = 60 * 60_000;
export const UNREADABLE_RUN_BACKOFF_MAX_MS = 24 * 60 * 60_000;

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
const MAX_PENDING_MARKS = 512;

const RUN_COMMENTS_CAPABILITY = 'run-comments-v1';
const RUNS_CAPABILITY = 'runs-crud-v1';
const CONFIRM_BATCH = 20;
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

export interface CommentPollFailure {
  readonly chat: SharedRunCommentTarget;
  readonly error: string;
}

export type SharedChatStanding = 'kept' | 'deleted' | 'unknown';

export interface PublicationCommentWatchPorts {
  readonly requests: CloudAccountRequestPort;
  readonly apiPrefix: string;
  supports(capability: string, account?: string): Promise<boolean | null>;
  sharedRun(chat: SharedRunCommentTarget): Promise<string | null>;
  chatStandings(
    chats: readonly SharedRunCommentTarget[],
  ): Promise<readonly SharedChatStanding[]>;
  readonly registry: SharedRunCommentRegistry;
  readonly prepareShare: RunSharePorts['prepare'];
  readonly shareRegistrations: RunSharePorts['registrations'];
  readonly reportPollFailure?: (failure: CommentPollFailure) => void;
  readonly reportSweepFailure?: (error: unknown) => void;
  readonly now?: () => number;
  readonly intervalMs?: number;
  readonly onPollSettled?: () => void;
}

type PollOutcome =
  | { readonly kind: 'detail'; readonly body: unknown }
  | { readonly kind: 'gone' }
  | { readonly kind: 'halt' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'failed'; readonly error: string };

export interface CommentWatchPoller {
  boundAccount(): string | undefined;
  start(): void;
  stop(): void;
  pollOnce(): Promise<void>;
  request(): boolean;
  subscribe(
    listener: (event: PublicationCommentEvent) => void,
    account: string | undefined,
  ): () => void;
}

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
    if (
      (result.status === 404 || result.status === 410) &&
      validatedMessage(result.body) !== undefined
    )
      return { kind: 'gone' };
    if (result.status < 200 || result.status > 299)
      return { kind: 'failed', error: `status ${result.status}` };
    return { kind: 'detail', body: result.body };
  };

  const emit = (event: PublicationCommentEvent, account: string): void => {
    for (const [listener, bound] of Array.from(listeners.entries()))
      if (bound === account) listener(event);
  };

  const pollEntry = async (
    entry: SharedRunCommentEntry,
    account: string,
  ): Promise<boolean> => {
    if (backoff.blocked(entry.externalId)) return true;
    if (boundAccount() !== account) return false;
    const outcome = await fetchRun(entry.externalId, account);
    if (boundAccount() !== account) return false;
    switch (outcome.kind) {
      case 'halt':
        return false;
      case 'gone':
        await ports.registry.hide(entry, account);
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
    if (
      entry.accountId === undefined &&
      detail.viewerUserId !== null &&
      detail.author?.userId === detail.viewerUserId &&
      (await ports.sharedRun(entry).catch(() => null)) === entry.externalId
    )
      await ports.registry.register(
        { ...entry, accountId: account },
        { ifWatched: true },
      );
    if (detail.commentRevision <= entry.lastPolledCommentRevision) return true;
    const { unreadCount, ownCommentsOnly } = countUnreadComments(detail, entry);
    const updated = await ports.registry.recordPolled(
      entry,
      {
        externalId: entry.externalId,
        commentRevision: detail.commentRevision,
        unreadCount,
      },
      () => boundAccount() === account,
    );
    if (!updated) return boundAccount() === account;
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
      if (!(await ports.registry.hasEntries())) return;
      if ((await ports.supports(RUN_COMMENTS_CAPABILITY, account)) === false)
        return;
      const window = await ports.registry.claimWindow(
        MAX_RUNS_PER_TICK,
        account,
      );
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
    } finally {
      running = false;
      ports.onPollSettled?.();
    }
  };

  return {
    boundAccount,
    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        void pollOnce();
      }, ports.intervalMs ?? COMMENT_POLL_INTERVAL_MS);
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

export function createCorePublicationCommentWatchModule(
  ports: PublicationCommentWatchPorts,
): RuntimeModule {
  const backoff = createUnreadableRunBackoff(
    ports.now ?? ((): number => Date.now()),
    ports.reportPollFailure,
  );
  const poller = createCommentWatchPoller(ports, backoff);
  const now = ports.now ?? ((): number => Date.now());
  const runShares = createRunShares({
    requests: ports.requests,
    apiPrefix: ports.apiPrefix,
    supports: (capability, account) => ports.supports(capability, account),
    prepare: ports.prepareShare,
    register: (target) => ports.registry.register(target),
    unregister: (target, externalId) =>
      ports.registry.unregister(target, undefined, externalId),
    registrations: ports.shareRegistrations,
    reportRegistrationFailure: (chat, error) =>
      ports.reportPollFailure?.({
        chat,
        error: `shared run registration: ${
          error instanceof Error ? error.message : String(error)
        }`,
      }),
  });

  const expectedAccount = (
    context: CanopyHandlerContext,
  ): { expectedAccountId?: string } => {
    const raw = context.metadata.expectedCloudAccountId?.trim();
    return raw ? { expectedAccountId: raw } : {};
  };

  const readComments = async (
    chat: SharedRunCommentTarget,
    externalId: string,
    context: CanopyHandlerContext,
  ): Promise<SharedRunCommentState | null> => {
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
        case 'inactive':
        case 'no_cloud':
          return null;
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

  const tolerateRegistryFailure = async (
    chat: SharedRunCommentTarget,
    update: Promise<void>,
  ): Promise<void> => {
    try {
      await update;
    } catch (error) {
      ports.reportPollFailure?.({
        chat,
        error: `registry update: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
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
      if (
        error instanceof CanopyOperationError &&
        error.payload.kind === 'capability_unavailable'
      )
        return { comments: null, lastSeenCommentRevision };
      throw error;
    }
    if (!externalId) return { comments: null, lastSeenCommentRevision };
    const expectedAccountId = context.metadata.expectedCloudAccountId;
    if (
      expectedAccountId !== undefined &&
      (await ports.supports(RUN_COMMENTS_CAPABILITY, expectedAccountId)) ===
        false
    )
      return { comments: null, lastSeenCommentRevision };
    const watched = entry?.externalId === externalId;
    if (!entry)
      await ports.registry
        .register(
          {
            ...params,
            externalId,
          },
          { ifUnwatched: true },
        )
        .catch(() => undefined);
    const seen = watched ? lastSeenCommentRevision : 0;
    if (expectedAccountId === undefined)
      return { comments: null, lastSeenCommentRevision: seen };
    const comments = await readComments(params, externalId, context);
    if (comments && entry && watched && isHiddenFrom(entry, expectedAccountId))
      await tolerateRegistryFailure(
        params,
        ports.registry.register(
          { ...params, externalId },
          { shownTo: expectedAccountId },
        ),
      );
    return { comments, lastSeenCommentRevision: seen };
  };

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
    if (context.metadata.deadlineAt !== undefined)
      throw operationError(
        'invalid_argument',
        'An unshare takes no deadline.',
        NEVER,
      );
    return runShares.stop(params, expectedAccountId, () =>
      sendUnshare(params, expectedAccountId, context.signal),
    );
  };

  const shareRun = (
    params: PublicationRunShareParams,
    context: CanopyHandlerContext,
  ): Promise<PublicationRunShareResult> => {
    const { expectedAccountId } = expectedAccount(context);
    if (expectedAccountId === undefined)
      throw operationError(
        'failed_precondition',
        'A share must name the signed-in cloud account.',
        NEVER,
      );
    if (context.metadata.deadlineAt !== undefined)
      throw operationError(
        'invalid_argument',
        'A share takes no deadline.',
        NEVER,
      );
    if (
      (params.shareScope === 'team' && params.teamId === undefined) ||
      (params.shareScope === 'organization' &&
        params.organizationId === undefined)
    )
      throw operationError(
        'invalid_argument',
        'A share must name the team or organization it goes to.',
        NEVER,
      );
    return runShares.share(params, expectedAccountId, context.signal);
  };

  const notSharedBy = new Set<string>();
  const sweepKey = (account: string, externalId: string): string =>
    `${account}\n${externalId}`;

  const sendUnshare = async (
    params: SharedRunCommentTarget & { readonly accountId?: string },
    expectedAccountId: string,
    signal: AbortSignal,
    deletedRunId?: string,
  ): Promise<PublicationRunUnshareResult> => {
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
    if (signal.aborted)
      throw operationError(
        'cancelled',
        'The unshare was cancelled before it was sent.',
        NEVER,
      );
    const runId =
      deletedRunId ??
      sharedRunIdempotencyKey(
        params.projectId,
        params.worktreeId,
        params.chatId,
      );
    const watchedBefore = await ports.registry.find(params).catch(() => null);
    const result = await ports.requests.request({
      audience: {
        operation: 'core.publication.run.unshare',
        key: randomUUID(),
      },
      method: 'DELETE',
      path: `${ports.apiPrefix}/runs/${encodeURIComponent(runId)}`,
      expectedAccountId,
      requireValidated401: true,
      signal,
    });
    const uncertain = (): CanopyOperationError =>
      operationError(
        'unavailable',
        'The run may already be unshared. Reload before trying again.',
        NEVER,
      );
    let unshared: boolean;
    let unsharedId: unknown;
    let answeredById = false;
    if (result.kind === 'refused') {
      switch (result.reason) {
        case 'inactive':
        case 'no_cloud':
          throw operationError(
            'capability_unavailable',
            'The background service has no cloud account for shared runs.',
            NEVER,
          );
        case 'signed_out':
          throw operationError(
            'unavailable',
            'The background service is still signing in to your cloud account. Try again.',
            SAME_REQUEST,
          );
        case 'unavailable':
        case 'stale':
        case 'source_failed':
          throw operationError(
            'unavailable',
            'The cloud account is unavailable. Try again.',
            SAME_REQUEST,
          );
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
        default:
          throw uncertain();
      }
    }
    const refusedWith = validatedMessage(result.body);
    if (result.status === 404 && refusedWith !== undefined) {
      unshared = false;
    } else if (
      (result.status === 400 || result.status === 403) &&
      refusedWith !== undefined
    ) {
      throw operationError(
        result.status === 400 ? 'invalid_argument' : 'permission_denied',
        refusedWith,
        NEVER,
      );
    } else if (result.status < 200 || result.status > 299) {
      throw uncertain();
    } else {
      const body =
        typeof result.body === 'object' &&
        result.body !== null &&
        !Array.isArray(result.body)
          ? result.body
          : {};
      const answered: unknown = Reflect.get(body, 'unshared');
      if (typeof answered !== 'boolean') throw uncertain();
      unshared = answered;
      unsharedId = Reflect.get(body, 'externalId');
      answeredById = deletedRunId !== undefined && unsharedId === deletedRunId;
    }
    if (deletedRunId === undefined) {
      if (
        watchedBefore &&
        (watchedBefore.accountId === expectedAccountId ||
          (watchedBefore.accountId === undefined &&
            unshared &&
            (unsharedId === undefined ||
              watchedBefore.externalId === unsharedId)))
      )
        await dropWatchAfterUnshare(params, watchedBefore.externalId);
      else
        await tolerateRegistryFailure(
          params,
          dropReplacedAfterUnshare(params, expectedAccountId, unsharedId),
        );
    } else if (
      unshared ||
      (answeredById && params.accountId === expectedAccountId)
    ) {
      await dropWatchAfterUnshare(params, deletedRunId);
      await ports.registry.dropReplaced(deletedRunId);
    } else notSharedBy.add(sweepKey(expectedAccountId, deletedRunId));
    return { unshared };
  };

  const dropReplacedAfterUnshare = async (
    chat: SharedRunCommentTarget,
    account: string,
    unsharedId: unknown,
  ): Promise<void> => {
    for (const run of await ports.registry.replaced())
      if (
        sharedRunCommentKey(run) === sharedRunCommentKey(chat) &&
        (run.accountId === account ||
          (run.accountId === undefined && run.externalId === unsharedId))
      )
        await ports.registry.dropReplaced(run.externalId);
  };

  const dropWatchAfterUnshare = async (
    chat: SharedRunCommentTarget,
    externalIdBefore: string,
  ): Promise<void> => {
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

  const deletedSince = new Map<string, number>();
  let sweeping: AbortController | null = null;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;

  const unshareDeletedChats = async (): Promise<void> => {
    if (sweeping) return;
    const account = poller.boundAccount();
    if (account === undefined) return;
    const sweep = new AbortController();
    sweeping = sweep;
    try {
      const listed = [
        ...(await ports.registry.entries()),
        ...(await ports.registry.replaced()),
      ];
      const deletedPages = async (
        runs: typeof listed,
      ): Promise<Set<string>> => {
        const pages = new Set(runs.map(({ externalId }) => externalId));
        const chats = listed.filter(({ externalId }) => pages.has(externalId));
        const standings = await ports.chatStandings(chats);
        chats.forEach(({ externalId }, index) => {
          if (standings[index] !== 'deleted') pages.delete(externalId);
        });
        return pages;
      };
      const owned = listed.filter(
        ({ accountId, externalId }) =>
          accountId === account &&
          !notSharedBy.has(sweepKey(account, externalId)),
      );
      if (
        owned.length > 0 &&
        (await ports.supports(SHARED_RUN_DELETE_BY_ID_CAPABILITY, account)) !==
          true
      ) {
        deletedSince.clear();
        return;
      }
      const keys = await deletedPages(owned);
      const at = now();
      const deleted = owned.filter(({ externalId }) => keys.has(externalId));
      for (const key of Array.from(deletedSince.keys()))
        if (!keys.has(key)) deletedSince.delete(key);
      const due = deleted.filter(({ externalId }) => {
        const since = deletedSince.get(externalId);
        if (since === undefined) deletedSince.set(externalId, at);
        return since !== undefined && at - since >= DELETED_CHAT_CONFIRM_MS;
      });
      let confirmed = new Set<string>();
      for (const [index, chat] of due.entries()) {
        const key = chat.externalId;
        if (index % CONFIRM_BATCH === 0)
          confirmed = await deletedPages(
            due.slice(index, index + CONFIRM_BATCH),
          );
        if (!confirmed.has(key)) continue;
        if (sweep.signal.aborted || poller.boundAccount() !== account) return;
        await sendUnshare(chat, account, sweep.signal, chat.externalId).then(
          () => {
            deletedSince.delete(key);
          },
          (error: unknown) =>
            ports.reportPollFailure?.({
              chat,
              error: `unshare after delete: ${
                error instanceof Error ? error.message : String(error)
              }`,
            }),
        );
      }
      if (due.length < deleted.length && !sweep.signal.aborted) confirmSoon();
    } catch (error) {
      ports.reportSweepFailure?.(error);
    } finally {
      sweeping = null;
    }
  };

  const confirmSoon = (): void => {
    if (confirmTimer) return;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      void unshareDeletedChats();
    }, DELETED_CHAT_CONFIRM_MS);
    confirmTimer.unref?.();
  };

  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  const startSweeps = (): void => {
    sweepTimer ??= setInterval(() => {
      void unshareDeletedChats();
    }, ports.intervalMs ?? COMMENT_POLL_INTERVAL_MS);
    sweepTimer.unref?.();
  };

  const stopSweeps = (): void => {
    if (sweepTimer) clearInterval(sweepTimer);
    if (confirmTimer) clearTimeout(confirmTimer);
    sweepTimer = null;
    confirmTimer = null;
    sweeping?.abort();
    deletedSince.clear();
  };

  return defineRuntimeModule({
    name: 'core.publication.comment.watch',
    plane: 'core',
    services: [
      {
        name: 'core.publication.comment.watch',
        plane: 'core',
        start: (): void => {
          poller.start();
          startSweeps();
          void runShares.start();
        },
        stop: {
          4: async (): Promise<void> => {
            stopSweeps();
            poller.stop();
            await runShares.close();
          },
        },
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
          context,
        ): Promise<{ watched: true }> => {
          const { expectedAccountId } = expectedAccount(context);
          await ports.registry.register({
            ...params,
            ...(expectedAccountId === undefined
              ? {}
              : { accountId: expectedAccountId }),
          });
          return { watched: true };
        },
        'core.publication.comment.unwatch': async (params) => ({
          removed: await ports.registry.unregister(params),
        }),
        'core.publication.comment.poll': () => {
          const started = poller.request();
          if (started) void unshareDeletedChats();
          return Promise.resolve({ started });
        },
        'core.publication.run.share': async (params, context) =>
          shareRun(params, context),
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
