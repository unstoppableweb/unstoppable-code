import 'server-only';
import { z } from 'zod';
import {
  CORE_FEEDBACK_INSTRUCTION_DEFINITIONS as I,
  CORE_FEEDBACK_QUERY_DEFINITIONS as Q,
} from '@canopy/protocol/canopy-core';
import {
  parseTurnFeedbackDetailRequest,
  parseTurnFeedbackRateRequest,
} from '@/lib/feedback/turn-feedback-contracts';
import {
  attachTurnFeedbackDetail,
  deleteTurnFeedback,
  listTurnFeedbackForChat,
  recordTurnFeedback,
  turnFeedbackStoredForMessage,
} from '@/lib/feedback/turn-feedback-service';
import {
  memoryFeedbackMembership,
  recordConnectionFactFeedback,
} from '@/lib/memory/connection-feedback';
import { withCommitHookIdempotency } from '@/lib/web-core/idempotency';
import {
  defineWebCoreOperation,
  refuse,
  WEB_CORE_KEYED_META,
  type WebCoreError,
} from './operations';
import type { WebCoreSession } from './connections';

function available(session: WebCoreSession): boolean {
  return (
    (session.auth.kind === 'browser' || session.auth.kind === 'desktop-key') &&
    !session.user.isAnonymous
  );
}

const DROPPED = { recorded: false, queued: false } as const;
const RECORDED = { recorded: true, queued: false } as const;
const LIST_CAP = 10_000;

function unavailable(): WebCoreError {
  return refuse('unavailable', 'Feedback is unavailable right now.', {
    retry: { kind: 'same_request' },
  });
}

const SUBMIT = I['core.feedback.submit'];
const [SUBMIT_RATED, SUBMIT_COMMENTED] = SUBMIT.params.options;

export const WEB_CORE_FEEDBACK_OPERATIONS = {
  'core.feedback.turn.rate': defineWebCoreOperation(
    'core.feedback.turn.rate',
    I['core.feedback.turn.rate'],
    async ({ session, params }) => {
      const request = parseTurnFeedbackRateRequest(params);
      if (!request.ok || request.value.clientChatId === undefined)
        return DROPPED;
      const result = await recordTurnFeedback({
        userId: session.user.id,
        request: request.value,
      });
      if (result.ok)
        return { ...RECORDED, feedbackId: result.value.feedbackId };
      if (result.status >= 500) throw unavailable();
      return DROPPED;
    },
    available,
  ),
  'core.feedback.turn.update': defineWebCoreOperation(
    'core.feedback.turn.update',
    I['core.feedback.turn.update'],
    async ({ session, params }) => {
      if (params.feedbackId === undefined) return DROPPED;
      const detail = parseTurnFeedbackDetailRequest(params);
      if (!detail.ok) return DROPPED;
      const result = await attachTurnFeedbackDetail({
        userId: session.user.id,
        feedbackId: params.feedbackId,
        ...detail.value,
        clientUserMessageId: params.clientUserMessageId.trim(),
      });
      if (result.ok) return RECORDED;
      if (result.status >= 500) throw unavailable();
      return DROPPED;
    },
    available,
  ),
  'core.feedback.turn.delete': defineWebCoreOperation(
    'core.feedback.turn.delete',
    I['core.feedback.turn.delete'],
    async ({ session, params }) => {
      const clientUserMessageId = params.clientUserMessageId.trim();
      const clearedUnlessStored = async () => {
        const stored = await turnFeedbackStoredForMessage({
          userId: session.user.id,
          clientUserMessageId,
        });
        if (!stored.ok) throw unavailable();
        return { cleared: !stored.value.stored };
      };
      if (params.feedbackId === undefined) return clearedUnlessStored();
      const result = await deleteTurnFeedback({
        userId: session.user.id,
        feedbackId: params.feedbackId,
        clientUserMessageId,
      });
      if (result.ok) return { cleared: true };
      if (result.status === 404) return clearedUnlessStored();
      if (result.status === 409) return { cleared: false };
      throw unavailable();
    },
    available,
  ),
  'core.feedback.turn.list': defineWebCoreOperation(
    'core.feedback.turn.list',
    Q['core.feedback.turn.list'],
    async ({ session, params }) => {
      const clientChatId = params.clientChatId.trim();
      if (clientChatId.length === 0) return { feedback: [] };
      const result = await listTurnFeedbackForChat({
        userId: session.user.id,
        clientChatId,
      });
      if (!result.ok) throw unavailable();
      return { feedback: result.value.slice(-LIST_CAP) };
    },
    available,
  ),
  'core.feedback.submit': defineWebCoreOperation(
    'core.feedback.submit',
    {
      ...SUBMIT,
      params: z.union([
        SUBMIT_RATED.extend(WEB_CORE_KEYED_META),
        SUBMIT_COMMENTED.extend(WEB_CORE_KEYED_META),
      ]),
    },
    async ({ session, params }) => {
      const allowed = async () =>
        (await memoryFeedbackMembership(
          session.user.id,
          params.organizationExternalId,
        )) !== null;
      if (!(await allowed())) return { recorded: false };
      const { deadlineAt } = params._meta;
      let ran = false;
      const answer = await withCommitHookIdempotency(
        session,
        { name: 'core.feedback.submit', result: SUBMIT.result },
        params._meta.idempotencyKey,
        params,
        async (settle) => {
          ran = true;
          if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
            throw refuse(
              'deadline_exceeded',
              'The request deadline passed before the write started.',
              { retry: { kind: 'same_idempotency_key' } },
            );
          const outcome = await recordConnectionFactFeedback(session, {
            organizationExternalId: params.organizationExternalId,
            searchId: params.searchId,
            factId: params.factId,
            ...('rating' in params ? { rating: params.rating } : {}),
            ...(params.comment === undefined
              ? {}
              : { comment: params.comment }),
            onCommit: (tx, _resource, result) => settle(tx, result),
          });
          if (outcome.ok) return outcome.output;
          if (outcome.error.code !== 'rate_limited')
            throw refuse('unavailable', 'Feedback is unavailable right now.');
          const delayMs =
            outcome.error.retryAfterSeconds === undefined
              ? undefined
              : outcome.error.retryAfterSeconds * 1000;
          throw refuse('resource_exhausted', outcome.error.message, {
            retry: {
              kind: 'same_idempotency_key',
              ...(delayMs === undefined ? {} : { delayMs }),
            },
          });
        },
      );
      if (!ran && !(await allowed())) return { recorded: false };
      return answer;
    },
    available,
  ),
};
