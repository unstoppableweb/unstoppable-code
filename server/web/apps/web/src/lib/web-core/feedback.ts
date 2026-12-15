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

/*
 * core.feedback.* on the web core (CAN-4171 B3c): thin handlers over the
 * hosted turn and memory feedback services the REST routes use. Nothing is
 * queued here, so `queued` is always false.
 */

/** A person's own feedback: a signed-in browser session or desktop key. */
function available(session: WebCoreSession): boolean {
  return (
    (session.auth.kind === 'browser' || session.auth.kind === 'desktop-key') &&
    !session.user.isAnonymous
  );
}

const DROPPED = { recorded: false, queued: false } as const;
const RECORDED = { recorded: true, queued: false } as const;
// The rows the list result may carry (its schema's cap).
const LIST_CAP = 10_000;

/** The service's own failure; its message stays server-side. */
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
      // The chat id is required here; the parser drops a blank one, which no
      // list could find and which would skip the service's chat-conflict check.
      if (!request.ok || request.value.clientChatId === undefined)
        return DROPPED;
      // shortcut: no work owner, so a new row stores a null organization;
      // the slice that wires the web UI resolves it.
      const result = await recordTurnFeedback({
        userId: session.user.id,
        request: request.value,
      });
      if (result.ok)
        return { ...RECORDED, feedbackId: result.value.feedbackId };
      if (result.status >= 500) throw unavailable();
      // A 409 (the turn is rated in another chat) drops, as on desktop.
      return DROPPED;
    },
    available,
  ),
  'core.feedback.turn.update': defineWebCoreOperation(
    'core.feedback.turn.update',
    I['core.feedback.turn.update'],
    async ({ session, params }) => {
      // Nothing is queued here, so a rating without a hosted id has no row.
      if (params.feedbackId === undefined) return DROPPED;
      const detail = parseTurnFeedbackDetailRequest(params);
      if (!detail.ok) return DROPPED;
      const result = await attachTurnFeedbackDetail({
        userId: session.user.id,
        feedbackId: params.feedbackId,
        ...detail.value,
        // The hosted id must rate the turn named, trimmed as rate stored it.
        clientUserMessageId: params.clientUserMessageId.trim(),
      });
      if (result.ok) return RECORDED;
      if (result.status >= 500) throw unavailable();
      // A 409: the hosted id rates another of the caller's turns.
      return DROPPED;
    },
    available,
  ),
  'core.feedback.turn.delete': defineWebCoreOperation(
    'core.feedback.turn.delete',
    I['core.feedback.turn.delete'],
    async ({ session, params }) => {
      // Trimmed, as rate stores it.
      const clientUserMessageId = params.clientUserMessageId.trim();
      // Cleared only when the caller has no rating of the turn stored, in any
      // chat; otherwise the client clears by the feedbackId turn.list gives it.
      const clearedUnlessStored = async () => {
        const stored = await turnFeedbackStoredForMessage({
          userId: session.user.id,
          clientUserMessageId,
        });
        if (!stored.ok) throw unavailable();
        return { cleared: !stored.value.stored };
      };
      // Without the hosted id nothing is deleted: a message id can repeat
      // across the caller's chats and delete names no chat.
      if (params.feedbackId === undefined) return clearedUnlessStored();
      const result = await deleteTurnFeedback({
        userId: session.user.id,
        feedbackId: params.feedbackId,
        clientUserMessageId,
      });
      if (result.ok) return { cleared: true };
      // A 404 is gone or never the caller's (no existence oracle), but a
      // stale id can outlive a re-rate: the turn may hold a newer rating.
      if (result.status === 404) return clearedUnlessStored();
      // A 409: the hosted id rates another turn, so nothing was deleted.
      if (result.status === 409) return { cleared: false };
      throw unavailable();
    },
    available,
  ),
  'core.feedback.turn.list': defineWebCoreOperation(
    'core.feedback.turn.list',
    Q['core.feedback.turn.list'],
    async ({ session, params }) => {
      // Rate stores the chat id trimmed and drops a blank one; match it.
      const clientChatId = params.clientChatId.trim();
      if (clientChatId.length === 0) return { feedback: [] };
      const result = await listTurnFeedbackForChat({
        userId: session.user.id,
        clientChatId,
      });
      if (!result.ok) throw unavailable();
      // shortcut: keeps the newest rows up to the cap; page if a chat ever
      // holds more ratings.
      return { feedback: result.value.slice(-LIST_CAP) };
    },
    available,
  ),
  // The key is bound to its params: a same-key retry replays the first
  // answer, and a same key with other params is refused before any write.
  // The answer is stored in the feedback's own transaction, as the MCP tool's
  // receipt is; a gated no-op commits nothing, so it stores nothing.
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
      // Access first, so an ineligible call claims no key.
      if (!(await allowed())) return { recorded: false };
      const { deadlineAt } = params._meta;
      let ran = false;
      // shortcut: as in every keyed web-core op, the key is claimed before the feedback rate limiter (an over-limit call inserts and deletes a pending claim) and the claim wait ignores deadlineAt; reorder both for all keyed ops in CAN-10175.
      const answer = await withCommitHookIdempotency(
        session,
        { name: 'core.feedback.submit', result: SUBMIT.result },
        params._meta.idempotencyKey,
        params,
        async (settle) => {
          ran = true;
          // Checked when the run starts, not at the insert; its key runs again.
          if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
            throw refuse(
              'deadline_exceeded',
              'The request deadline passed before the write started.',
              { retry: { kind: 'same_idempotency_key' } },
            );
          // The MCP tool's gates: membership, memory search, the rate limit.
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
      // A replay, stored or waited on, answers only while access still holds.
      if (!ran && !(await allowed())) return { recorded: false };
      return answer;
    },
    available,
  ),
};
