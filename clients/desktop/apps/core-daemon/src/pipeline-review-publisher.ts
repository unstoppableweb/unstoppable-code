import { CanopyOperationError } from '@canopy/core-runtime';
import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  publishReviewOutputs,
  type PipelineRunHostSteps,
} from '@canopy/core-runtime/node/pipeline/host';
import { reviewPublishWireKey } from '@canopy/core-runtime/node/pipeline/host/review-publish';
import {
  REVIEW_APPROVAL_REASONS,
  REVIEW_PUBLISH_CLIENT_NAME,
  ReviewPublishResultSchema,
  type ReviewPublishResult,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  callWebCoreJsonRpc,
  releaseFence,
  WEB_CORE_TEARDOWN_TIMEOUT_MS,
  type DaemonCatalogCloudCredentials,
} from './catalog-mcp-curated';

const CALL_TIMEOUT_MS = 180_000;
const DEADLINE_MARGIN_MS = 5_000;

const OUTCOME_UNKNOWN: ReviewPublishResult = {
  status: 'failed',
  reason: 'outcome_unknown',
};
const GITHUB_ERROR: ReviewPublishResult = {
  status: 'failed',
  reason: 'github_error',
};
const NOT_OFFERED: ReviewPublishResult = {
  status: 'unavailable',
  reason: 'flag_off',
};

export interface DaemonReviewPublisherOptions {
  readonly cloud: DaemonCloudEndpoint;
  readonly readCloudCredentials: () => Promise<DaemonCatalogCloudCredentials | null>;
  readonly buildVersion: string;
  readonly fetch?: typeof fetch;
}

type PublishRequest = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'github-publish-review' }
>;

export interface DaemonReviewPublication {
  readonly review: Omit<PublishRequest, 'action'>;
  readonly owner: string;
  readonly executionRef: string;
  readonly idempotencyKey: string;
  readonly deadline: number;
  readonly mayHavePosted: boolean;
}

export interface DaemonReviewPublisher extends PipelineRunHostSteps {
  publish(
    publication: DaemonReviewPublication,
    signal: AbortSignal,
  ): Promise<ReviewPublishResult | undefined>;
}

export type BindDaemonReviewPublisher = (
  accountId: string,
) => Promise<DaemonReviewPublisher | undefined>;

type Attempt =
  | { readonly kind: 'answered'; readonly result: ReviewPublishResult }
  | { readonly kind: 'params_refused' }
  | { readonly kind: 'not_sent' }
  | { readonly kind: 'lost' };

function refusalOf(error: unknown, dispatched: boolean): Attempt {
  const payload =
    error instanceof CanopyOperationError ? error.payload : undefined;
  if (!dispatched)
    return payload?.kind === 'capability_unavailable'
      ? { kind: 'answered', result: NOT_OFFERED }
      : { kind: 'not_sent' };
  const { details } = payload ?? {};
  if (
    typeof details === 'object' &&
    details !== null &&
    'outcome' in details &&
    details.outcome === 'unknown'
  )
    return { kind: 'lost' };
  switch (payload?.kind) {
    case 'capability_unavailable':
    case 'permission_denied':
      return { kind: 'answered', result: NOT_OFFERED };
    case 'unauthenticated':
      return { kind: 'not_sent' };
    case 'invalid_argument':
      return { kind: 'params_refused' };
    case undefined:
    case 'deadline_exceeded':
    case 'unavailable':
    case 'cancelled':
      return { kind: 'lost' };
    default:
      return { kind: 'answered', result: GITHUB_ERROR };
  }
}

export function createDaemonReviewPublisher(
  options: DaemonReviewPublisherOptions,
): BindDaemonReviewPublisher {
  const credentialsOf = async (
    accountId: string,
  ): Promise<DaemonCatalogCloudCredentials | null> => {
    const credentials = await options.readCloudCredentials().catch(() => null);
    if (credentials === null || credentials.accountId === accountId)
      return credentials;
    releaseFence(credentials.fence);
    return null;
  };

  const attempt = async (
    accountId: string,
    params: Record<string, unknown>,
    deadline: number,
    signal: AbortSignal,
  ): Promise<Attempt> => {
    const timeoutMs = Math.min(CALL_TIMEOUT_MS, deadline - Date.now());
    if (signal.aborted || timeoutMs <= 0) return { kind: 'not_sent' };
    const held = await credentialsOf(accountId);
    if (held === null) return { kind: 'not_sent' };
    const credentials = held.fence
      ? {
          ...held,
          fence: {
            ...held.fence,
            signal: AbortSignal.any([held.fence.signal, signal]),
          },
        }
      : held;
    let dispatched = false;
    try {
      const raw = await callWebCoreJsonRpc({
        cloud: options.cloud,
        credentials,
        method: 'core.pullRequest.review.publish',
        params,
        fetcher: options.fetch ?? globalThis.fetch,
        teardownTimeoutMs: WEB_CORE_TEARDOWN_TIMEOUT_MS,
        clientVersion: options.buildVersion,
        clientName: REVIEW_PUBLISH_CLIENT_NAME,
        timeoutMs,
        idempotency: 'keyed',
        onDispatch: () => {
          dispatched = true;
        },
      });
      const result = ReviewPublishResultSchema.safeParse(raw);
      return result.success
        ? { kind: 'answered', result: result.data }
        : { kind: 'lost' };
    } catch (error) {
      return refusalOf(error, dispatched);
    } finally {
      releaseFence(credentials.fence);
    }
  };

  const publish = async (
    accountId: string,
    publication: DaemonReviewPublication,
    signal: AbortSignal,
  ): Promise<ReviewPublishResult | undefined> => {
    const base = {
      ...publication.review,
      owner: publication.owner,
      executionRef: publication.executionRef,
      _meta: {
        idempotencyKey: reviewPublishWireKey(publication.idempotencyKey),
      },
    };
    let params: Record<string, unknown> = {
      ...base,
      knownApprovalReasons: [...REVIEW_APPROVAL_REASONS],
    };
    const deadline = publication.deadline - DEADLINE_MARGIN_MS;
    let { mayHavePosted } = publication;
    let resent = false;
    let trimmed = false;
    for (;;) {
      const answer = await attempt(accountId, params, deadline, signal);
      switch (answer.kind) {
        case 'answered':
          return mayHavePosted &&
            (answer.result.status === 'unavailable' ||
              (answer.result.status === 'failed' &&
                answer.result.reason === 'github_error'))
            ? OUTCOME_UNKNOWN
            : answer.result;
        case 'params_refused':
          if (trimmed) return mayHavePosted ? OUTCOME_UNKNOWN : GITHUB_ERROR;
          trimmed = true;
          params = base;
          break;
        case 'not_sent':
          return resent ? OUTCOME_UNKNOWN : undefined;
        case 'lost':
          if (resent) return OUTCOME_UNKNOWN;
          resent = true;
          mayHavePosted = true;
      }
    }
  };

  return async (accountId) => {
    const held = await credentialsOf(accountId);
    if (held === null) return undefined;
    releaseFence(held.fence);
    return {
      publish: (publication, signal) => publish(accountId, publication, signal),
      answer: async (request, { sentToApp }, signal) => {
        if (
          request.request.action !== 'github-publish-review' ||
          request.owner === null
        )
          return undefined;
        const { action: _action, ...review } = request.request;
        void _action;
        const result = await publish(
          accountId,
          {
            review,
            owner: request.owner,
            executionRef: request.executionId,
            idempotencyKey: request.requestId,
            deadline: Date.parse(request.deadlineAt),
            mayHavePosted: sentToApp,
          },
          signal,
        );
        return (
          result && { status: 'success', outputs: publishReviewOutputs(result) }
        );
      },
    };
  };
}
