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

export interface SharedRunCommentChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface PublicationCommentWritesPorts {
  readonly requests: CloudAccountRequestPort;
  readonly apiPrefix: string;
  supports(capability: string): Promise<boolean | null>;
  sharedRun(chat: SharedRunCommentChat): Promise<string | null>;
}

const MAX_KEYED_COMMENT_WRITES = 512;
const MAX_SERVER_MESSAGE_LENGTH = 4_096;
const RUNS_CAPABILITY = 'runs-crud-v1';
const RUN_COMMENTS_CAPABILITY = 'run-comments-v1';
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

function sendUncertain(): CanopyOperationError {
  return operationError(
    'unavailable',
    'The comment may have been saved. Reload the comments before sending it again.',
    NEVER,
    { code: CODES.SEND_UNCERTAIN },
  );
}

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

function presendRefusal(
  refusal: CloudAccountRequestRefusal,
): CanopyOperationError | undefined {
  switch (refusal.reason) {
    case 'inactive':
    case 'no_cloud':
    case 'signed_out':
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
    case 'revoked':
    case 'rejected':
    case 'unreachable':
    case 'invalid_response':
      return undefined;
  }
}

interface WriteFailure {
  readonly error: CanopyOperationError;
  readonly outcome: 'refused' | 'contended' | 'uncertain';
}

function sentRefusal(refusal: CloudAccountRequestRefusal): WriteFailure {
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
  if (message === undefined)
    return { error: sendUncertain(), outcome: 'uncertain' };
  switch (response.status) {
    case 400:
      return {
        error: operationError('invalid_argument', message, NEVER),
        outcome: 'refused',
      };
    case 404:
      return {
        error: operationError('not_found', message, NEVER),
        outcome: 'uncertain',
      };
    case 409:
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
  return { error: sendUncertain(), outcome: 'uncertain' };
}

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

  const forget = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    error.payload.retry.kind !== 'never';
  const unsent = new WeakSet<CanopyOperationError>();
  const commentWrites = new KeyedOutcomes<string>({
    reusedError: keyReused,
    forget: (error): boolean =>
      forget(error) ||
      (error instanceof CanopyOperationError &&
        (error.payload.kind === 'conflict' || unsent.has(error))),
    max: MAX_KEYED_COMMENT_WRITES,
  });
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
        if ((await ports.supports(RUN_COMMENTS_CAPABILITY)) === false)
          throw operationError(
            'capability_unavailable',
            'The background service cannot confirm run comments on this server.',
            NEVER,
            { details: { reason: 'capability_unlisted' } },
          );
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
        if (!landed) failure = { error: sendUncertain(), outcome: 'uncertain' };
      }
      if (failure) {
        if (id !== undefined) {
          if (failure.outcome === 'contended')
            sentKeys.set(id, { fingerprint, resend: true });
          else if (failure.outcome === 'refused') sentKeys.delete(id);
        }
        throw failure.outcome === 'uncertain'
          ? failure.error
          : markedNotSent(failure.error);
      }
      if (id !== undefined) sentKeys.set(id, { fingerprint, run: target });
      return target;
    });
    if (landed) return { comments: landed };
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
