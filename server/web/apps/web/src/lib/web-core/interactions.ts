import 'server-only';
import {
  CORE_APPROVAL_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_QUERY_DEFINITIONS,
  CORE_APPROVAL_STREAM_DEFINITIONS,
  CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  type CanopyStreamCursor,
  type CoreApprovalListedRequest,
  type CoreApprovalRequest,
  type CoreApprovalRequestEventsItem,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  cloudInteractionAnswerSchema,
  MAX_DENIAL_REASON,
} from '@/lib/cloud/agent-interaction-wire';
import type { CloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import {
  listCloudChatApprovals,
  respondToCloudChatInteraction,
  type CloudChatApproval,
} from '@/lib/cloud/cloud-chat-interactions';
import { loggerFor } from '@/lib/logger';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import type { ChatEventSource } from '@/lib/web-core/events';
import { WEB_CORE_CURSOR_EPOCH } from '@/lib/web-core/identity';
import {
  defineWebCoreOperation,
  defineWebCoreStream,
  refuse,
  unservedScope,
  WebCoreError,
  type WebCoreDomainOperation,
  type WebCoreStreamFrame,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';

const LIST = CORE_APPROVAL_QUERY_DEFINITIONS['core.approval.request.list'];
const RESPOND =
  CORE_APPROVAL_INSTRUCTION_DEFINITIONS['core.approval.request.respond'];
const QUESTION =
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS['core.chat.question.respond'];
const EVENTS = CORE_APPROVAL_STREAM_DEFINITIONS['core.approval.request.events'];
const UNSERVED_ANSWER_FIELDS = [
  'scope',
  'expectedRevision',
  'mainHosted',
  'commandId',
] as const;

const log = loggerFor('web-core');

const CORE_INTERACTION_TIMEOUT_MS = 10 * 60 * 1000;

const STATE: Readonly<
  Partial<Record<CloudChatApproval['status'], CoreApprovalRequest['state']>>
> = {
  PENDING: 'pending',
  APPROVED: 'allowed',
  REJECTED: 'denied',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
};

const LIST_RESOURCE = {
  kind: 'after_refresh',
  resource: 'core.approval.request.list',
} as const;

async function accessFor(
  session: WebCoreSession,
  chatId: string,
  capability: 'VIEW' | 'PROMPT',
): Promise<CloudChatAccess | null> {
  if (!isUuid(chatId)) return null;
  const { resolveCloudChatAccess } =
    await import('@/lib/cloud/cloud-chat-access');
  const access = await resolveCloudChatAccess(session.user, chatId);
  return access?.actor.capabilities.includes(capability) === true
    ? access
    : null;
}

async function chatFor(
  session: WebCoreSession,
  chatId: string,
  capability: 'VIEW' | 'PROMPT',
): Promise<CloudChatAccess['chat'] | null> {
  return (await accessFor(session, chatId, capability))?.chat ?? null;
}

function coreFailure(
  error: unknown,
  retry: 'same_request' | 'same_idempotency_key',
): never {
  if (
    error instanceof CoreApiError &&
    (error.status >= 500 || error.status === 429)
  )
    throw refuse('unavailable', 'Agentic Core is unavailable.', {
      retry: { kind: retry },
    });
  throw error;
}

function requestOf(chatId: string, approval: CloudChatApproval) {
  const state = STATE[approval.status];
  if (state === undefined) return null;
  const requestedAt = new Date(approval.createdAt);
  return {
    requestId: `${chatId}/${approval.id}`,
    sessionId: chatId,
    chatId,
    turnId: null,
    target: {
      kind: 'tool',
      toolName: approval.toolName.slice(0, 256),
      providerId: null,
    },
    explanation: approval.input.slice(0, 4096),
    policyRevision: 0,
    state,
    requestedAt: requestedAt.toISOString(),
    expiresAt: new Date(
      requestedAt.getTime() + CORE_INTERACTION_TIMEOUT_MS,
    ).toISOString(),
    subagentId: null,
    suggestedRule: null,
  } satisfies CoreApprovalRequest;
}

async function approvalsOf(
  chat: CloudChatAccess['chat'],
  retry: 'same_request' | 'same_idempotency_key',
  revision?: number,
): Promise<CoreApprovalListedRequest[]> {
  const approvals = await listCloudChatApprovals(chat).catch((error: unknown) =>
    coreFailure(error, retry),
  );
  return approvals.flatMap((approval) => {
    const request = requestOf(chat.chatId, approval);
    if (request === null) return [];
    if (revision === undefined) return [request];
    const { toolCallId, details, explainable, deferredAt } = approval;
    const presentation = { toolCallId, details, explainable };
    return [
      {
        ...request,
        presentation:
          revision < CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION
            ? presentation
            : { ...presentation, deferredAt },
      },
    ];
  });
}

const list = defineWebCoreOperation(
  'core.approval.request.list',
  LIST,
  async ({ session, params }) => {
    const unserved = unservedScope(
      session,
      params.scope,
      ['chatId'],
      ['chatId'],
    );
    if (unserved !== null) throw unserved;
    const offset =
      params.cursor === null
        ? 0
        : /^[1-9]\d{0,8}$/.test(params.cursor)
          ? Number(params.cursor)
          : -1;
    if (offset < 0)
      throw refuse(
        'invalid_argument',
        'The cursor is not one this core issued.',
      );
    const access = await accessFor(session, params.scope.chatId ?? '', 'VIEW');
    if (access === null) throw refuse('not_found', 'The chat was not found.');
    const revised = params.revision !== undefined;
    const matching = (
      await approvalsOf(access.chat, 'same_request', params.revision)
    ).filter(
      (request) =>
        params.states.length === 0 || params.states.includes(request.state),
    );
    const end = offset + params.limit;
    const canPrompt = access.actor.capabilities.includes('PROMPT');
    return {
      requests: matching.slice(offset, end),
      nextCursor: end < matching.length ? String(end) : null,
      ...(revised
        ? {
            viewer: {
              canAnswerQuestions: canPrompt,
              canApprove: canPrompt && !session.user.isAnonymous,
            },
          }
        : {}),
    };
  },
);

const respond = defineWebCoreOperation(
  'core.approval.request.respond',
  RESPOND,
  async ({ session, params }) => {
    const notFound = () =>
      refuse('not_found', 'The approval request was not found.');
    const [chatId, interactionId, ...rest] = params.requestId.split('/');
    if (!chatId || !interactionId || rest.length > 0) throw notFound();
    const chat = session.user.isAnonymous
      ? null
      : await chatFor(session, chatId, 'PROMPT');
    if (chat === null) throw notFound();
    if (params.policyRevision !== 0)
      throw refuse('conflict', 'The approval policy has changed.', {
        retry: LIST_RESOURCE,
      });
    if (params.createRule !== null)
      throw refuse(
        'failed_precondition',
        'This request suggests no rule to create.',
        { retry: LIST_RESOURCE },
      );
    if ('grantId' in params && params.grantId !== null)
      throw refuse(
        'failed_precondition',
        'This request offers no rule to grant.',
        {
          retry: LIST_RESOURCE,
        },
      );
    const answer = cloudInteractionAnswerSchema.safeParse({
      kind: 'approval',
      approved: params.decision === 'allow',
      ...(params.message === null ? {} : { reason: params.message }),
      ...(params.stopTurn ? { interrupt: true } : {}),
    });
    if (!answer.success)
      throw refuse(
        'invalid_argument',
        `A reason is at most ${MAX_DENIAL_REASON} characters.`,
      );
    const { withIdempotency } = await import('@/lib/web-core/idempotency');
    return withIdempotency(
      session,
      { name: 'core.approval.request.respond', result: RESPOND.result },
      params._meta.idempotencyKey,
      params,
      async () => {
        const request = (await approvalsOf(chat, 'same_idempotency_key')).find(
          (candidate) =>
            candidate.requestId === `${chat.chatId}/${interactionId}`,
        );
        if (request === undefined) throw notFound();
        const settled = refuse(
          'failed_precondition',
          'The approval request is no longer pending.',
          { retry: LIST_RESOURCE },
        );
        if (request.state !== 'pending') throw settled;
        const approved = params.decision === 'allow';
        const outcome = await respondToCloudChatInteraction(
          chat,
          interactionId,
          answer.data,
          session.user.id,
        ).catch((error: unknown) => coreFailure(error, 'same_idempotency_key'));
        if (outcome.kind === 'not-found') throw notFound();
        if (outcome.kind === 'already-resolved') throw settled;
        if (outcome.kind === 'invalid')
          throw refuse('invalid_argument', outcome.message);
        const state: CoreApprovalRequest['state'] = approved
          ? 'allowed'
          : 'denied';
        return { ...request, state };
      },
    );
  },
  undefined,
  { requiresLease: true },
);

const QUESTION_NOT_FOUND = 'core.chat.question.notFound';

const question = defineWebCoreOperation(
  'core.chat.question.respond',
  QUESTION,
  async ({ session, params }) => {
    const unsupported = UNSERVED_ANSWER_FIELDS.filter(
      (field) => params[field] !== undefined,
    );
    if (unsupported.length > 0)
      throw refuse(
        'capability_unavailable',
        'These answer fields are not available on this core.',
        { details: { reason: 'unserved', unsupported } },
      );
    const notFound = () =>
      refuse('not_found', 'The question was not found.', {
        code: QUESTION_NOT_FOUND,
      });
    const answer = cloudInteractionAnswerSchema.safeParse(
      params.dismissed === true
        ? params.answers === undefined
          ? { kind: 'dismiss' }
          : null
        : {
            kind: 'answer',
            answers: Object.entries(params.answers ?? {}).map(
              ([questionId, value]) =>
                typeof value === 'object' && value !== null
                  ? { ...value, questionId, question: '' }
                  : value,
            ),
          },
    );
    if (
      !answer.success ||
      (answer.data.kind === 'answer' && answer.data.answers.length === 0)
    )
      throw refuse(
        'invalid_argument',
        'Send answers keyed by question ID, or dismissed: true.',
      );
    const chat = await chatFor(session, params.chatId, 'PROMPT');
    const { prisma } = await import('@/lib/prisma');
    const row =
      chat === null
        ? null
        : await prisma.cloudChat.findUnique({
            where: { externalId: chat.chatId },
            select: {
              taskChatExternalId: true,
              title: true,
              modelDefinitionId: true,
              createdAt: true,
              updatedAt: true,
            },
          });
    if (chat === null || row === null) throw notFound();
    const outcome = await respondToCloudChatInteraction(
      chat,
      params.questionId,
      answer.data,
      session.user.id,
    ).catch((error: unknown) => coreFailure(error, 'same_request'));
    if (outcome.kind === 'not-found') throw notFound();
    if (outcome.kind === 'already-resolved')
      throw refuse('failed_precondition', 'The question is already settled.', {
        code: 'core.chat.question.invalidState',
        retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
      });
    if (outcome.kind === 'invalid')
      throw refuse('invalid_argument', outcome.message);
    return {
      chatId: chat.chatId,
      workspaceId: chat.workspaceId,
      worktreeId: row.taskChatExternalId ?? chat.chatId,
      title: row.title ?? '',
      state: 'running' as const,
      revision: 0,
      modelId: row.modelDefinitionId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  },
);

type Settlement = Pick<
  Extract<CoreApprovalRequestEventsItem, { requestId: string }>,
  'kind' | 'state'
>;

const SETTLED: ReadonlyMap<unknown, Settlement> = new Map([
  ['APPROVED', { kind: 'resolved', state: 'allowed' }],
  ['REJECTED', { kind: 'resolved', state: 'denied' }],
  ['EXPIRED', { kind: 'expired', state: 'expired' }],
  ['CANCELLED', { kind: 'cancelled', state: 'cancelled' }],
]);

function uncoded(error: unknown): unknown {
  if (!(error instanceof WebCoreError) || error.payload.code === undefined)
    return error;
  const { code: _code, ...payload } = error.payload;
  return new WebCoreError(payload);
}

export interface ApprovalEventSources {
  chat(
    session: WebCoreSession,
    access: CloudChatAccess,
  ): Promise<ChatEventSource | null>;
}

const CLOUD_APPROVAL_EVENTS: ApprovalEventSources = {
  async chat(session, access) {
    const { cloudChatEventSource } = await import('@/lib/web-core/events');
    return cloudChatEventSource(session, access);
  },
};

type EventsParams = z.output<typeof EVENTS.params>;

async function approvalEventSource(
  sources: ApprovalEventSources,
  session: WebCoreSession,
  scope: EventsParams['scope'],
) {
  const unserved = unservedScope(session, scope, ['chatId'], ['chatId']);
  if (unserved !== null) throw unserved;
  const access = await accessFor(session, scope.chatId ?? '', 'VIEW');
  if (access === null) throw refuse('not_found', 'The chat was not found.');
  const source = await sources.chat(session, access).catch((error: unknown) => {
    throw uncoded(error);
  });
  if (source === null)
    throw refuse(
      'capability_unavailable',
      'Conversation v1 chats have no approval events.',
      { details: { reason: 'conversation_v1' } },
    );
  return { chat: access.chat, source };
}

function sequenceOf(id: string | undefined): number | null {
  const match = /^(?:stream:)?(\d+)(?::|$)/.exec(id ?? '');
  const sequence = match ? Number(match[1]) : Number.NaN;
  return Number.isSafeInteger(sequence) ? sequence : null;
}

function pauseUnlessRefused(error: unknown): void {
  if (error instanceof WebCoreError && error.payload.kind !== 'unavailable')
    throw uncoded(error);
  log.warn('web core approval events unavailable', { error });
}

async function* approvalFrames(
  sources: ApprovalEventSources,
  context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
  },
): AsyncGenerator<WebCoreStreamFrame> {
  const stored = EVENTS.params.safeParse(context.params);
  if (!stored.success)
    throw refuse('internal', 'The subscription params are unreadable.');
  let opened: Awaited<ReturnType<typeof approvalEventSource>>;
  try {
    opened = await approvalEventSource(
      sources,
      context.session,
      stored.data.scope,
    );
  } catch (error) {
    pauseUnlessRefused(error);
    return;
  }
  const { chat, source } = opened;
  const stillViewable = async (): Promise<void> => {
    if (!(await source.viewable()))
      throw refuse('not_found', 'The chat was not found.');
  };
  let last = context.from.sequence;
  const { jsonObject, sseFrames } = await import('@/lib/web-core/events');
  let body: ReadableStream<Uint8Array> | null;
  try {
    body = await source.events(String(last), context.signal);
  } catch (error) {
    pauseUnlessRefused(error);
    return;
  }
  if (body === null) return;
  for await (const frame of sseFrames(body)) {
    if (context.signal.aborted) return;
    await stillViewable();
    if (frame.event === 'conversation.recovery_required') {
      const { payload } = refuse(
        'failed_precondition',
        'The chat history was reset; list its approvals again.',
        { retry: LIST_RESOURCE },
      );
      yield { kind: 'end', outcome: 'error', error: payload };
      return;
    }
    if (
      frame.event !== 'approval.requested' &&
      frame.event !== 'interaction.resolved'
    )
      continue;
    const sequence = sequenceOf(frame.id);
    if (sequence === null || sequence <= last) continue;
    const payload = jsonObject(frame.data);
    const interactionId = payload?.interactionId;
    if (typeof interactionId !== 'string') continue;
    const requestId = `${chat.chatId}/${interactionId}`;
    let item: CoreApprovalRequestEventsItem | null = null;
    if (frame.event === 'interaction.resolved') {
      const settled = SETTLED.get(payload?.status);
      if (payload?.type === 'APPROVAL_REQUEST' && settled !== undefined)
        item = { ...settled, requestId, occurredAt: new Date().toISOString() };
    } else {
      let requests: CoreApprovalRequest[];
      try {
        requests = await approvalsOf(chat, 'same_request');
      } catch (error) {
        pauseUnlessRefused(error);
        return;
      }
      const request = requests.find(
        (candidate) => candidate.requestId === requestId,
      );
      if (request)
        item = { kind: 'request', request, occurredAt: request.requestedAt };
    }
    if (item === null) continue;
    last = sequence;
    const cursor = { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence };
    yield {
      kind: 'item',
      cursor,
      itemId: `core-event:${sequence}`,
      occurredAt: item.occurredAt,
      item,
      ready: stillViewable,
    };
  }
}

async function openApprovalEvents(
  sources: ApprovalEventSources,
  session: WebCoreSession,
  params: EventsParams,
): Promise<WebCoreStreamStart> {
  const cursor = params.cursor;
  if (cursor !== null) {
    if (cursor.daemonEpoch !== WEB_CORE_CURSOR_EPOCH)
      throw refuse(
        'failed_precondition',
        'The cursor is from another core epoch.',
        { retry: LIST_RESOURCE },
      );
    if (!Number.isSafeInteger(cursor.sequence))
      throw refuse('invalid_argument', 'The cursor sequence is out of range.');
  }
  const { source } = await approvalEventSource(sources, session, params.scope);
  if (cursor !== null)
    return { from: cursor, acceptedCursor: cursor, maxInFlight: 256 };
  const { eventAfter } = await source.snapshot().catch((error: unknown) => {
    throw uncoded(error);
  });
  const sequence = /^\d+$/.test(eventAfter) ? Number(eventAfter) : Number.NaN;
  if (!Number.isSafeInteger(sequence))
    throw refuse('internal', 'The chat has no readable event position.');
  return {
    from: { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence },
    acceptedCursor: null,
    maxInFlight: 256,
  };
}

export const WEB_CORE_APPROVAL_EVENT_HANDLERS = {
  open: openApprovalEvents,
  frames: approvalFrames,
};

const events = defineWebCoreStream(
  'core.approval.request.events',
  EVENTS,
  ({ session, params }) =>
    openApprovalEvents(CLOUD_APPROVAL_EVENTS, session, params),
  (context) => approvalFrames(CLOUD_APPROVAL_EVENTS, context),
  isRealtimeStreamEnabled,
);

export const WEB_CORE_INTERACTION_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.approval.request.events': events,
  'core.approval.request.list': list,
  'core.approval.request.respond': respond,
  'core.chat.question.respond': question,
};
