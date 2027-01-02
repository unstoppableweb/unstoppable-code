import {
  CoreFeedbackTurnSummarySchema,
  type CoreFeedbackTurnListResult,
  type CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  type CORE_FEEDBACK_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core/core';
import type {
  TurnFeedbackRating,
  TurnFeedbackReason,
} from '@canopy/protocol/turn-feedback';

import { canopyCancelledError, CanopyOperationError } from '../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../runtime/types';

export interface CoreFeedbackQueuedRating {
  clientUserMessageId: string;
  clientChatId: string;
  rating: TurnFeedbackRating;
  queuedAt: number;
  accountId?: string;
  workOwner?: string;
  provider?: string;
  model?: string;
  eventType?: string;
  chatMode?: string;
  appVersion?: string;
  reason?: TurnFeedbackReason;
  comment?: string;
}

export interface CoreFeedbackMemoryRequest {
  organizationExternalId: string;
  searchId: string;
  factId: string;
  rating?: 'like' | 'dislike';
  comment?: string;
}

export interface CoreFeedbackHost {
  localOnly(): boolean;
  appVersion(): string | undefined;
  accountId(): Promise<string | undefined>;
  workOwner(turn: {
    clientChatId: string;
    projectId?: string;
    worktreeId?: string;
  }): Promise<string | undefined>;
  cloud(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      body?: object;
      workOwner?: string;
      expectedAccountId?: string;
      signal?: AbortSignal;
    },
  ): Promise<unknown>;
  retryable(error: unknown): boolean;
  gone(error: unknown): boolean;
  readonly outbox: {
    read(): Promise<CoreFeedbackQueuedRating[]>;
    enqueue(entry: CoreFeedbackQueuedRating): Promise<void>;
    amend(detail: {
      clientUserMessageId: string;
      accountId: string | undefined;
      reason?: TurnFeedbackReason;
      comment?: string;
    }): Promise<boolean>;
    remove(
      clientUserMessageId: string,
      accountId: string | undefined,
    ): Promise<void>;
    removeBatch(clientUserMessageIds: string[]): Promise<void>;
  };
  readonly listReplyBytes: number;
  submitMemoryFeedback(request: CoreFeedbackMemoryRequest): Promise<{
    recorded: boolean;
    feedback?: { rating?: string; comment?: string; createdAt?: string };
  }>;
}

export interface CoreFeedbackHandlers {
  queries: CanopyDispatcherHandlerMap<typeof CORE_FEEDBACK_QUERY_DEFINITIONS>;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_FEEDBACK_INSTRUCTION_DEFINITIONS
  >;
  flush(signal?: AbortSignal): Promise<void>;
}

const TURNS = '/api/v1/feedback/turns';

function localOnlyRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: 'Turn feedback is off in a local-only build.',
    retry: { kind: 'never' },
  });
}

type TurnSummary = CoreFeedbackTurnListResult['feedback'][number];
const LIST_CAP = 5_000;
const LIST_ENVELOPE_BYTES = 4 * 1024;
const SUMMARY_FIELDS = Object.keys(CoreFeedbackTurnSummarySchema.shape);

function serverRow(row: unknown): TurnSummary | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const parsed = CoreFeedbackTurnSummarySchema.safeParse(
    Object.fromEntries(
      Object.entries(row).filter(([key]) => SUMMARY_FIELDS.includes(key)),
    ),
  );
  return parsed.success ? parsed.data : undefined;
}

type TurnFields = Pick<
  CoreFeedbackQueuedRating,
  | 'clientUserMessageId'
  | 'clientChatId'
  | 'rating'
  | 'provider'
  | 'model'
  | 'eventType'
  | 'chatMode'
  | 'appVersion'
>;
function turnOf(r: TurnFields): TurnFields {
  return {
    clientUserMessageId: r.clientUserMessageId,
    clientChatId: r.clientChatId,
    rating: r.rating,
    ...(r.provider === undefined ? {} : { provider: r.provider }),
    ...(r.model === undefined ? {} : { model: r.model }),
    ...(r.eventType === undefined ? {} : { eventType: r.eventType }),
    ...(r.chatMode === undefined ? {} : { chatMode: r.chatMode }),
    ...(r.appVersion === undefined ? {} : { appVersion: r.appVersion }),
  };
}

function detailOf(entry: { reason?: TurnFeedbackReason; comment?: string }): {
  reason?: TurnFeedbackReason;
  comment?: string;
} {
  return {
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.comment === undefined ? {} : { comment: entry.comment }),
  };
}

export function createCoreFeedbackHandlers(
  host: CoreFeedbackHost,
): CoreFeedbackHandlers {
  const turnsOn = (): void => {
    if (host.localOnly()) throw localOnlyRefusal();
  };
  const post = async (
    rating: TurnFields & { workOwner?: string },
    options?: { expectedAccountId?: string; signal?: AbortSignal },
  ): Promise<string | undefined> => {
    const posted = await host.cloud(TURNS, {
      method: 'POST',
      body: turnOf(rating),
      ...(rating.workOwner === undefined
        ? {}
        : { workOwner: rating.workOwner }),
      ...(options?.expectedAccountId === undefined
        ? {}
        : { expectedAccountId: options.expectedAccountId }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
    if (typeof posted !== 'object' || posted === null) return undefined;
    const feedbackId = CoreFeedbackTurnSummarySchema.shape.feedbackId.safeParse(
      'feedbackId' in posted ? posted.feedbackId : undefined,
    );
    return feedbackId.success ? feedbackId.data : undefined;
  };

  let flushing: Promise<void> | null = null;
  const flushOnce = async (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return;
    const accountId = await host.accountId();
    if (signal?.aborted) return;
    const entries = (await host.outbox.read()).filter(
      (entry) => entry.accountId === undefined || entry.accountId === accountId,
    );
    const settled: string[] = [];
    try {
      for (const entry of entries) {
        if (signal?.aborted) return;
        if ((await host.accountId()) !== accountId) return;
        try {
          const feedbackId = await post(entry, {
            ...(accountId === undefined
              ? {}
              : { expectedAccountId: accountId }),
            ...(signal === undefined ? {} : { signal }),
          });
          if (
            feedbackId !== undefined &&
            (entry.reason !== undefined || entry.comment !== undefined)
          ) {
            if (signal?.aborted) return;
            if ((await host.accountId()) !== accountId) return;
            await host.cloud(`${TURNS}/${encodeURIComponent(feedbackId)}`, {
              method: 'PATCH',
              body: detailOf(entry),
              ...(accountId === undefined
                ? {}
                : { expectedAccountId: accountId }),
              ...(signal === undefined ? {} : { signal }),
            });
          }
          settled.push(entry.clientUserMessageId);
        } catch (error) {
          if (signal?.aborted || host.retryable(error)) return;
          settled.push(entry.clientUserMessageId);
        }
      }
    } finally {
      if (settled.length > 0) {
        await host.outbox.removeBatch(settled);
      }
    }
  };

  return {
    instructions: {
      'core.feedback.turn.rate': async (params, context) => {
        turnsOn();
        const appVersion = host.appVersion();
        const workOwner = await host.workOwner(params);
        const accountId = await host.accountId();
        const rating = {
          ...turnOf(params),
          ...(appVersion === undefined ? {} : { appVersion }),
          ...(workOwner === undefined ? {} : { workOwner }),
        };
        if (context.signal.aborted) return { recorded: false, queued: false };
        try {
          const feedbackId = await post(
            rating,
            accountId === undefined
              ? undefined
              : { expectedAccountId: accountId },
          );
          await host.outbox.remove(params.clientUserMessageId, accountId);
          return {
            recorded: true,
            queued: false,
            ...(feedbackId === undefined ? {} : { feedbackId }),
          };
        } catch (error) {
          if (!host.retryable(error) || context.signal.aborted)
            return { recorded: false, queued: false };
          await host.outbox.enqueue({
            ...rating,
            queuedAt: Date.now(),
            ...(accountId === undefined ? {} : { accountId }),
          });
          return { recorded: false, queued: true };
        }
      },
      'core.feedback.turn.update': async (params, context) => {
        turnsOn();
        const detail = detailOf(params);
        const accountId = await host.accountId();
        const amend = async (): Promise<{
          recorded: false;
          queued: boolean;
        }> => ({
          recorded: false,
          queued:
            !context.signal.aborted &&
            (await host.outbox.amend({
              clientUserMessageId: params.clientUserMessageId,
              accountId,
              ...detail,
            })),
        });
        if (context.signal.aborted) return { recorded: false, queued: false };
        if (params.feedbackId === undefined) return amend();
        try {
          await host.cloud(
            `${TURNS}/${encodeURIComponent(params.feedbackId)}`,
            {
              method: 'PATCH',
              body: detail,
              ...(accountId === undefined
                ? {}
                : { expectedAccountId: accountId }),
            },
          );
          return { recorded: true, queued: false };
        } catch (error) {
          return host.retryable(error)
            ? amend()
            : { recorded: false, queued: false };
        }
      },
      'core.feedback.turn.delete': async (params, context) => {
        turnsOn();
        const accountId = await host.accountId();
        if (context.signal.aborted) return { cleared: false };
        await host.outbox.remove(params.clientUserMessageId, accountId);
        if (params.feedbackId === undefined) return { cleared: true };
        if (context.signal.aborted) return { cleared: false };
        try {
          await host.cloud(
            `${TURNS}/${encodeURIComponent(params.feedbackId)}`,
            {
              method: 'DELETE',
              ...(accountId === undefined
                ? {}
                : { expectedAccountId: accountId }),
            },
          );
          return { cleared: true };
        } catch (error) {
          return { cleared: host.gone(error) };
        }
      },
      'core.feedback.submit': async (params) => {
        const result = await host.submitMemoryFeedback({
          organizationExternalId: params.organizationExternalId,
          searchId: params.searchId,
          factId: params.factId,
          ...('rating' in params ? { rating: params.rating } : {}),
          ...(params.comment === undefined ? {} : { comment: params.comment }),
        });
        const feedback = result.feedback;
        return {
          recorded: result.recorded === true,
          ...(feedback === undefined || typeof feedback.createdAt !== 'string'
            ? {}
            : {
                feedback: {
                  ...(feedback.rating === 'like' ||
                  feedback.rating === 'dislike'
                    ? { rating: feedback.rating }
                    : {}),
                  ...(typeof feedback.comment === 'string'
                    ? { comment: feedback.comment }
                    : {}),
                  createdAt: feedback.createdAt,
                },
              }),
        };
      },
    },
    queries: {
      'core.feedback.turn.list': async (params, context) => {
        turnsOn();
        const beforeAccountId = await host.accountId();
        let rows: unknown[] = [];
        try {
          const listed = await host.cloud(
            `${TURNS}?clientChatId=${encodeURIComponent(params.clientChatId)}`,
            {
              method: 'GET',
              signal: context.signal,
              ...(beforeAccountId === undefined
                ? {}
                : { expectedAccountId: beforeAccountId }),
            },
          );
          if (
            typeof listed === 'object' &&
            listed !== null &&
            'feedback' in listed &&
            Array.isArray(listed.feedback)
          )
            rows = listed.feedback;
        } catch {
          rows = [];
        }
        if (context.signal.aborted) throw canopyCancelledError();
        const accountId = await host.accountId();
        if (accountId !== beforeAccountId) rows = [];
        const byMessage = new Map<string, TurnSummary>();
        for (const row of rows) {
          const summary = serverRow(row);
          if (summary) byMessage.set(summary.clientUserMessageId, summary);
        }
        const queued = new Set<string>();
        for (const entry of await host.outbox.read()) {
          if (entry.clientChatId !== params.clientChatId) continue;
          if (entry.accountId !== undefined && entry.accountId !== accountId)
            continue;
          queued.add(entry.clientUserMessageId);
          const at = new Date(entry.queuedAt).toISOString();
          byMessage.set(entry.clientUserMessageId, {
            clientUserMessageId: entry.clientUserMessageId,
            rating: entry.rating,
            ...(entry.reason === undefined ? {} : { reason: entry.reason }),
            hasComment: entry.comment !== undefined,
            createdAt: at,
            updatedAt: at,
          });
        }
        const encoder = new TextEncoder();
        const merged = Array.from(byMessage.values());
        const sizes = merged.map(
          (row) => encoder.encode(JSON.stringify(row)).length + 1,
        );
        let count = merged.length;
        let bytes = sizes.reduce(
          (sum, size) => sum + size,
          LIST_ENVELOPE_BYTES,
        );
        return {
          feedback: merged.filter((row, index) => {
            if (queued.has(row.clientUserMessageId)) return true;
            if (count <= LIST_CAP && bytes <= host.listReplyBytes) return true;
            count -= 1;
            bytes -= sizes[index] ?? 0;
            return false;
          }),
        };
      },
    },
    flush: (signal?: AbortSignal) =>
      (flushing ??= flushOnce(signal).finally(() => {
        flushing = null;
      })),
  };
}
