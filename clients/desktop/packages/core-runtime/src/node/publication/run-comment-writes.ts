import { createHash, randomUUID } from 'node:crypto';
import {
  CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
  PUBLICATION_COMMENT_ERROR_CODES,
  SharedRunCommentDetailSchema,
  type CanopyErrorKind,
  type CanopyJsonValue,
  type CanopyRetryDirective,
  type PublicationCommentMutationResult,
  type SharedRunCommentState,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type {
  CloudAccountRequest,
  CloudAccountRequestPort,
  CloudAccountRequestRefusal,
  CloudAccountResponse,
} from '../cloud-account/request-port';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import { sharedRunCommentState } from './run-comment-state';

/*
 * `core.publication.comment.create`, `.reply` and `.update` on core-daemon
 * (CAN-10301), over the CAN-6997 Cloud account request port: the hosted runs
 * routes, with the daemon's own account, fenced to its credential generation
 * and never holding the key. The behavior is Electron main's in-process
 * adapter's (CAN-4169 PR 3b): the shared chat names its hosted run through its
 * committed share metadata, a write that may have landed is never sent twice
 * under its key, and every refusal carries the one retry its schema binds.
 *
 * A refusal made before anything is sent, because this daemon cannot serve the
 * chat, has no account for it or cannot confirm run comments, is
 * `capability_unavailable`, which Electron main answers as a typed, retryable
 * failure. Refusals made before a send are never cached against their key.
 */

/** The shared chat a comment write names, as the runs:comments channels do. */
export interface SharedRunCommentChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface PublicationCommentWritesPorts {
  readonly requests: CloudAccountRequestPort;
  /** `/api/v1/{apiNamespace}`: the hosted runs routes sit under it. */
  readonly apiPrefix: string;
  /**
   * Whether the account record's capability list names `capability`. Null
   * when it holds no list: the route itself answers then. False declines the
   * write before sending (`capability_unavailable`), since the list can lag
   * the Cloud.
   */
  supports(capability: string): Promise<boolean | null>;
  /**
   * The hosted run id in the chat's committed share metadata, or null when
   * the chat is not shared. Throws a `capability_unavailable`
   * CanopyOperationError for a chat scope this daemon does not serve.
   */
  sharedRun(chat: SharedRunCommentChat): Promise<string | null>;
}

/** Settled comment-thread write keys kept for replay. */
const MAX_KEYED_COMMENT_WRITES = 512;
const MAX_SERVER_MESSAGE_LENGTH = 4_096;
/** Run CRUD; the replay re-reads the run through it. */
const RUNS_CAPABILITY = 'runs-crud-v1';
/** Two-way run comments, a capability of their own (CAN-397). */
const RUN_COMMENTS_CAPABILITY = 'run-comments-v1';
/**
 * The hosted runs routes' comments-only reply (CAN-10309): the run's
 * messages, threads, revision and viewer, never its diff or transcript, so a
 * large run's reply stays far under the request port's 5 MiB cap. An older
 * Cloud ignores the query and answers the whole detail, which parses alike.
 */
const COMMENTS_VIEW = '?view=comments';
const CODES = PUBLICATION_COMMENT_ERROR_CODES;

const NEVER: CanopyRetryDirective = { kind: 'never' };
const SAME_KEY: CanopyRetryDirective = { kind: 'same_idempotency_key' };
const REFRESH: CanopyRetryDirective = {
  kind: 'after_refresh',
  resource: 'core.publication.comment.list',
};

type CommentCode = (typeof CODES)[keyof typeof CODES];

function operationError(
  kind: CanopyErrorKind,
  message: string,
  retry: CanopyRetryDirective,
  options: {
    code?: CommentCode;
    details?: Record<string, CanopyJsonValue>;
  } = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: message.slice(0, MAX_SERVER_MESSAGE_LENGTH),
    retry,
    ...(options.code ? { code: options.code } : {}),
    ...(options.details ? { details: options.details } : {}),
  });
}

/**
 * The same refusal, marked `details.sent: false`: the hosted write was never
 * sent, or the Cloud refused it and landed nothing, so the caller may send the
 * key again on any daemon connection (CAN-10351).
 */
function markedNotSent(error: CanopyOperationError): CanopyOperationError {
  const { details } = error.payload;
  const kept =
    typeof details === 'object' && details !== null && !Array.isArray(details)
      ? details
      : {};
  return new CanopyOperationError(
    { ...error.payload, details: { ...kept, sent: false } },
    error.runtimeCause,
  );
}

function keyReused(): CanopyOperationError {
  return operationError(
    'conflict',
    'This idempotency key was used with other parameters.',
    NEVER,
  );
}

/** A write that left the process and may have landed: never sent again. */
function sendUncertain(): CanopyOperationError {
  return operationError(
    'unavailable',
    'The comment may have been saved. Reload the comments before sending it again.',
    NEVER,
    { code: CODES.SEND_UNCERTAIN },
  );
}

/**
 * The validated error message of a hosted JSON error envelope (`{ error }` or
 * `{ error: { message } }`), or undefined when the body is not one: a
 * gateway's or captive portal's answer is not the Cloud's refusal.
 */
export function validatedMessage(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return undefined;
  const error: unknown = Reflect.get(body, 'error');
  const message: unknown =
    typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && !Array.isArray(error)
        ? Reflect.get(error, 'message')
        : undefined;
  return typeof message === 'string' && message.trim().length > 0
    ? message
    : undefined;
}

/**
 * A port refusal made before anything was sent. Undefined for the refusals
 * that may follow a sent request (`revoked`, `rejected`, `unreachable`,
 * `invalid_response`).
 */
function presendRefusal(
  refusal: CloudAccountRequestRefusal,
): CanopyOperationError | undefined {
  switch (refusal.reason) {
    case 'inactive':
    case 'no_cloud':
    case 'signed_out':
      // No account here to send with.
      return operationError(
        'capability_unavailable',
        'The background service has no cloud account for run comments.',
        NEVER,
        { details: { reason: refusal.reason } },
      );
    case 'account_mismatch':
      return operationError(
        'capability_unavailable',
        "The background service's cloud account is not the signed-in account.",
        NEVER,
        { details: { reason: refusal.reason } },
      );
    case 'session_expired':
      return operationError(
        'unauthenticated',
        'The cloud account session has expired.',
        REFRESH,
      );
    case 'unavailable':
    case 'stale':
    case 'source_failed':
      return operationError(
        'unavailable',
        'The cloud account is unavailable. Try again.',
        SAME_KEY,
      );
    case 'audience':
    case 'path':
    case 'invalid_request':
      return operationError(
        'internal',
        'The comment request could not be sent.',
        NEVER,
      );
    // The port also answers `revoked` once the daemon's lifetime ends after
    // the fetch went out (shutdown), so it may follow a sent write.
    case 'revoked':
    case 'rejected':
    case 'unreachable':
    case 'invalid_response':
      return undefined;
  }
}

/**
 * A sent write's failure, and whether the Cloud confirmed it landed nothing
 * (`refused`) or refused it as contended (`contended`).
 */
interface WriteFailure {
  readonly error: CanopyOperationError;
  readonly outcome: 'refused' | 'contended' | 'uncertain';
}

function sentRefusal(refusal: CloudAccountRequestRefusal): WriteFailure {
  // A validated 401 (or one echoing the credential): the Cloud's own refusal.
  if (refusal.reason === 'rejected')
    return {
      error: operationError(
        'unauthenticated',
        validatedMessage(refusal.body) ??
          'The cloud account is no longer signed in.',
        REFRESH,
      ),
      outcome: 'refused',
    };
  return { error: sendUncertain(), outcome: 'uncertain' };
}

function statusFailure(response: CloudAccountResponse): WriteFailure {
  const message = validatedMessage(response.body);
  // A gateway's answer: the write may have reached the Cloud behind it.
  if (message === undefined)
    return { error: sendUncertain(), outcome: 'uncertain' };
  switch (response.status) {
    case 400:
      return {
        error: operationError('invalid_argument', message, NEVER),
        outcome: 'refused',
      };
    case 404:
      // The hosted route commits before it reloads the viewer's run, so a
      // 404 may follow a committed write: the key keeps its receipt.
      return {
        error: operationError('not_found', message, NEVER),
        outcome: 'uncertain',
      };
    case 409:
      // Rolled back after its serializable retries ran out.
      return {
        error: operationError(
          'conflict',
          message,
          {
            kind: 'same_idempotency_key',
            delayMs: Math.min(
              Math.max(response.retryAfterMs ?? 1_000, 1),
              86_400_000,
            ),
          },
          { code: CODES.WRITE_CONTENDED },
        ),
        outcome: 'contended',
      };
    case 429:
      return {
        error: operationError('resource_exhausted', message, NEVER, {
          code: CODES.LIMIT_REACHED,
        }),
        outcome: 'refused',
      };
  }
  // Any other status from the Cloud may follow a committed write.
  return { error: sendUncertain(), outcome: 'uncertain' };
}

/** A detail that is not a run's comments, or a body that is not JSON. */
export function commentStateOf(
  body: unknown,
): SharedRunCommentState | undefined {
  const parsed = SharedRunCommentDetailSchema.safeParse(body);
  if (!parsed.success) return undefined;
  try {
    return sharedRunCommentState(parsed.data);
  } catch {
    return undefined;
  }
}

type Send = (externalId: string) => Pick<
  CloudAccountRequest,
  'method' | 'path' | 'body'
> & {
  readonly operation:
    | 'core.publication.comment.create'
    | 'core.publication.comment.reply'
    | 'core.publication.comment.update';
};

export function createCorePublicationCommentWritesModule(
  ports: PublicationCommentWritesPorts,
): RuntimeModule {
  const runPath = (externalId: string): string =>
    `${ports.apiPrefix}/runs/${encodeURIComponent(externalId)}`;

  const expectedAccount = (
    context: CanopyHandlerContext,
  ): { expectedAccountId?: string } => {
    const raw = context.metadata.expectedCloudAccountId;
    if (raw === undefined) return {};
    const trimmed = raw.trim();
    if (trimmed.length === 0)
      throw operationError(
        'capability_unavailable',
        "The background service's cloud account is not the signed-in account.",
        NEVER,
        { details: { reason: 'account_mismatch' } },
      );
    return { expectedAccountId: trimmed };
  };

  /** The run's current comment state, read as one hosted read. */
  const readComments = async (
    externalId: string,
    operation: ReturnType<Send>['operation'],
    context: CanopyHandlerContext,
  ): Promise<SharedRunCommentState> => {
    const unavailable = (): CanopyOperationError =>
      operationError(
        'unavailable',
        'The shared run could not be read.',
        SAME_KEY,
      );
    if ((await ports.supports(RUNS_CAPABILITY)) === false) throw unavailable();
    const result = await ports.requests.request({
      audience: { operation, key: randomUUID() },
      path: `${runPath(externalId)}${COMMENTS_VIEW}`,
      ...expectedAccount(context),
      requireValidated401: true,
    });
    if (result.kind === 'refused') {
      switch (result.reason) {
        case 'inactive':
        case 'no_cloud':
        case 'signed_out':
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
          throw unavailable();
      }
    }
    if (result.status === 404 && validatedMessage(result.body) !== undefined)
      // Hosted answers a lost grant and a missing run with the same 404.
      throw operationError(
        'not_found',
        validatedMessage(result.body) ?? 'The shared run was not found.',
        NEVER,
      );
    if (result.status < 200 || result.status > 299) throw unavailable();
    const comments = commentStateOf(result.body);
    if (!comments) throw unavailable();
    return comments;
  };

  // Only a failure that offers a retry may run again under its key. Terminal
  // ones stay, so the key keeps refusing other parameters.
  const forget = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    error.payload.retry.kind !== 'never';
  // A landed write keeps only the hosted run it was sent to, so a key's
  // replay re-reads that run instead of holding a whole run's comments.
  // Refusals made before anything was sent: a same-key retry checks afresh,
  // so a refusal whose cause clears (custody catching up, a chat shared
  // since) never sticks to the key.
  const unsent = new WeakSet<CanopyOperationError>();
  const commentWrites = new KeyedOutcomes<string>({
    reusedError: keyReused,
    // A reused key's refusal must not bind the key to the other params.
    forget: (error): boolean =>
      forget(error) ||
      (error instanceof CanopyOperationError &&
        (error.payload.kind === 'conflict' || unsent.has(error))),
    max: MAX_KEYED_COMMENT_WRITES,
  });
  // Every key whose write may have landed, kept past the outcome cache's
  // eviction so the hosted write is never sent twice: its params'
  // fingerprint, and the run once it landed. A refusal the Cloud confirmed
  // drops it; a contended one keeps only the fingerprint, free to resend.
  // shortcut: one entry of short strings per landed or uncertain write (and per 409), for the process's life and lost on restart; the hosted routes deduplicating by key replaces it (CAN-7897).
  const sentKeys = new Map<
    string,
    { fingerprint: string; run?: string; resend?: true }
  >();

  const writeComment = async (
    params: SharedRunCommentChat,
    context: CanopyHandlerContext,
    send: Send,
  ): Promise<PublicationCommentMutationResult> => {
    let landed: SharedRunCommentState | undefined;
    const { idempotencyKey, expectedCloudAccountId } = context.metadata;
    // A key's outcome and receipt belong to the Cloud account the write goes
    // as: the same key after an account switch is a new write for the new
    // account, never a replay of the old account's (CAN-10347). Trimmed as
    // expectedAccount sends it, so one account is one scope.
    const accountKey =
      idempotencyKey === undefined
        ? undefined
        : `${expectedCloudAccountId?.trim() ?? ''}\0${idempotencyKey}`;
    const id =
      accountKey === undefined
        ? undefined
        : `${context.caller.principalId}\0${accountKey}`;
    const fingerprint = createHash('sha256')
      .update(stableStringify(params) ?? 'null')
      .digest('hex');
    const keyed =
      accountKey === undefined
        ? context
        : {
            ...context,
            metadata: { ...context.metadata, idempotencyKey: accountKey },
          };
    const externalId = await commentWrites.run(keyed, params, async () => {
      const receipt = id === undefined ? undefined : sentKeys.get(id);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) throw keyReused();
        if (receipt.run !== undefined) return receipt.run;
        if (!receipt.resend) throw sendUncertain();
      }
      let account: ReturnType<typeof expectedAccount>;
      let target: string;
      try {
        // A comment write takes no deadline: once sent it runs to its answer,
        // so a deadline could only end the call while the write may still
        // land. Main sends none (review 9).
        if (context.metadata.deadlineAt !== undefined)
          throw operationError(
            'invalid_argument',
            'A comment write takes no deadline.',
            NEVER,
          );
        account = expectedAccount(context);
        const shared = await ports.sharedRun({
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          chatId: params.chatId,
        });
        if (!shared)
          throw operationError(
            'failed_precondition',
            'This chat is not currently shared as a run.',
            REFRESH,
          );
        target = shared;
        // The account record's list is as old as the daemon's last
        // provisioning, so a Cloud that added comments since reads as
        // unsupported here: decline before sending (a Known limit, CAN-10301).
        if ((await ports.supports(RUN_COMMENTS_CAPABILITY)) === false)
          throw operationError(
            'capability_unavailable',
            'The background service cannot confirm run comments on this server.',
            NEVER,
            { details: { reason: 'capability_unlisted' } },
          );
        // A call that ended before the send, by a cancel, its lease or its
        // connection, sends nothing, and a same-key retry sends afresh.
        if (context.signal.aborted)
          throw operationError(
            'cancelled',
            'The comment was cancelled before it was sent.',
            NEVER,
          );
      } catch (error) {
        if (!(error instanceof CanopyOperationError)) throw error;
        const marked = markedNotSent(error);
        unsent.add(marked);
        throw marked;
      }
      if (id !== undefined) sentKeys.set(id, { fingerprint });
      const request = send(target);
      // Bound to the call's lease and connection: a write never commits for
      // a caller that is gone (CAN-10351).
      const result = await ports.requests.request({
        audience: { operation: request.operation, key: randomUUID() },
        method: request.method,
        path: request.path,
        body: request.body,
        ...account,
        requireValidated401: true,
        signal: context.signal,
      });
      let failure: WriteFailure | undefined;
      if (result.kind === 'refused') {
        const presend = presendRefusal(result);
        if (presend) {
          if (id !== undefined) sentKeys.delete(id);
          const marked = markedNotSent(presend);
          unsent.add(marked);
          throw marked;
        }
        failure = sentRefusal(result);
      } else if (result.status < 200 || result.status > 299) {
        failure = statusFailure(result);
      } else {
        landed = commentStateOf(result.body);
        // A reply that isn't a run's comments: the write may have landed.
        if (!landed) failure = { error: sendUncertain(), outcome: 'uncertain' };
      }
      if (failure) {
        if (id !== undefined) {
          if (failure.outcome === 'contended')
            sentKeys.set(id, { fingerprint, resend: true });
          else if (failure.outcome === 'refused') sentKeys.delete(id);
        }
        // The Cloud's own refusal, or a write it rolled back, landed nothing.
        throw failure.outcome === 'uncertain'
          ? failure.error
          : markedNotSent(failure.error);
      }
      if (id !== undefined) sentKeys.set(id, { fingerprint, run: target });
      return target;
    });
    if (landed) return { comments: landed };
    // A replay or a same-key join: never send again; re-read the run the
    // write went to, as it is now, so a caller who lost access fails closed.
    return {
      comments: await readComments(
        externalId,
        send(externalId).operation,
        context,
      ),
    };
  };

  return defineRuntimeModule({
    name: 'core.publication.comment.writes',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.publication.comment.create': (params, context) =>
          writeComment(params, context, (externalId) => ({
            operation: 'core.publication.comment.create',
            method: 'POST',
            path: `${runPath(externalId)}/comments${COMMENTS_VIEW}`,
            body: {
              body: params.body,
              ...(params.anchor ? { anchor: params.anchor } : {}),
            },
          })),
        'core.publication.comment.reply': (params, context) =>
          writeComment(params, context, (externalId) => ({
            operation: 'core.publication.comment.reply',
            method: 'POST',
            path: `${runPath(externalId)}/comments/${encodeURIComponent(params.threadId)}${COMMENTS_VIEW}`,
            body: { body: params.body },
          })),
        'core.publication.comment.update': (params, context) =>
          writeComment(params, context, (externalId) => ({
            operation: 'core.publication.comment.update',
            method: 'PATCH',
            path: `${runPath(externalId)}/comments/${encodeURIComponent(params.threadId)}${COMMENTS_VIEW}`,
            body: { status: params.status },
          })),
      },
      streams: {},
    },
  });
}
