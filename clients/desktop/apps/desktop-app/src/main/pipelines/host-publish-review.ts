import { app } from 'electron';
import {
  CORE_PULL_REQUEST_REVIEW_PUBLISH_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  REVIEW_APPROVAL_REASONS,
  REVIEW_PUBLISH_CLIENT_NAME,
  composeCanopyInstructionRegistries,
  type CanopyErrorPayload,
  type ReviewPublishParams,
  type ReviewPublishResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyClientError,
  createCanopyClient,
  type CanopyClient,
} from '@canopy/core-client';
import { CanopyTransportError } from '@canopy/core-transport';
import {
  publishReviewOutputs,
  type PublishReviewRequestInputs,
} from '@canopy/execution-engine/pipelines/host-publish-review';
import { reviewPublishWireKey } from '@canopy/core-runtime/node/pipeline/host/review-publish';
import { portableOwner } from '@canopy/execution-engine/node/pipelines/host-request-portable';
import type {
  PipelineHostActionCaller,
  PipelineHostActionResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  connectWebCore,
  type WebCoreBindingOptions,
} from '../canopy-cloud/web-core-connection';
import { logMainProcessWarn } from '../lib/main-process-logging';

const DEFINITIONS = {
  queries: CORE_TRANSPORT_QUERY_DEFINITIONS,
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    CORE_PULL_REQUEST_REVIEW_PUBLISH_INSTRUCTION_DEFINITIONS,
  ),
  streams: {},
} as const;

type PublishParams = ReviewPublishParams & {
  readonly _meta: { readonly idempotencyKey: string };
};

type PublishClient = CanopyClient<
  typeof DEFINITIONS.queries,
  typeof DEFINITIONS.instructions
>;

export const PUBLISH_REVIEW_CALL_TIMEOUT_MS = 180_000;

async function webCoreBinding(): Promise<WebCoreBindingOptions> {
  const { desktopWebCoreBindingOptions } = await import('../ipc/cloud-chats');
  return { ...desktopWebCoreBindingOptions(), isEnabled: () => true };
}

async function openClient(
  binding: WebCoreBindingOptions,
  clientVersion: string,
  signal: AbortSignal,
): Promise<PublishClient> {
  return createCanopyClient({
    connection: await connectWebCore(binding, signal),
    clientName: REVIEW_PUBLISH_CLIENT_NAME,
    clientVersion,
    definitions: DEFINITIONS,
    signal,
  });
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyTransportError
    ? error.payload
    : null;
}

function logUnavailable(
  stage: 'setup' | 'connect' | 'call',
  error: unknown,
): void {
  const payload = payloadOf(error);
  logMainProcessWarn('[review-publish] Unavailable before publishing', {
    stage,
    kind: payload?.kind ?? null,
    message:
      payload?.message ??
      (error instanceof Error ? error.message : String(error)),
  });
}

type Attempt =
  | { readonly kind: 'answered'; readonly result: ReviewPublishResult }
  | { readonly kind: 'lost' }
  | { readonly kind: 'params_refused' };

const NOT_RUN_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'capability_unavailable',
  'permission_denied',
]);
const LOST_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'deadline_exceeded',
  'unavailable',
  'cancelled',
]);

async function attempt(
  binding: WebCoreBindingOptions,
  clientVersion: string,
  params: PublishParams,
  signal: AbortSignal,
): Promise<Attempt> {
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(PUBLISH_REVIEW_CALL_TIMEOUT_MS),
  ]);
  let client: PublishClient;
  try {
    client = await openClient(binding, clientVersion, deadline);
  } catch (error) {
    logUnavailable('connect', error);
    return {
      kind: 'answered',
      result: {
        status: 'unavailable',
        reason:
          payloadOf(error)?.kind === 'unauthenticated'
            ? 'not_signed_in'
            : 'flag_off',
      },
    };
  }
  try {
    const result = await client.instruction(
      'core.pullRequest.review.publish',
      params,
    );
    return { kind: 'answered', result };
  } catch (error) {
    const payload = payloadOf(error);
    if (payload === null || LOST_KINDS.has(payload.kind))
      return { kind: 'lost' };
    if (payload.kind === 'unauthenticated' || NOT_RUN_KINDS.has(payload.kind))
      logUnavailable('call', error);
    if (payload.kind === 'unauthenticated')
      return {
        kind: 'answered',
        result: { status: 'unavailable', reason: 'not_signed_in' },
      };
    if (payload.kind === 'invalid_argument') return { kind: 'params_refused' };
    if (NOT_RUN_KINDS.has(payload.kind))
      return {
        kind: 'answered',
        result: { status: 'unavailable', reason: 'flag_off' },
      };
    return {
      kind: 'answered',
      result: { status: 'failed', reason: 'github_error' },
    };
  } finally {
    await client.close().catch((): undefined => undefined);
  }
}

function settled(result: ReviewPublishResult): PipelineHostActionResult {
  return { status: 'success', outputs: publishReviewOutputs(result) };
}

export interface WebCoreReviewPublication {
  readonly owner: ReviewPublishParams['owner'];
  readonly pr: ReviewPublishParams['pr'];
  readonly reviewedHead: string;
  readonly reviewedUncommitted: boolean;
  readonly payload: ReviewPublishParams['payload'];
  readonly approvalFacts: ReviewPublishParams['approvalFacts'];
  readonly executionRef: string;
  readonly idempotencyKey: string;
}

const PARAMS_REFUSED: ReviewPublishResult = {
  status: 'failed',
  reason: 'github_error',
};

async function attemptNegotiated(
  binding: WebCoreBindingOptions,
  clientVersion: string,
  params: PublishParams,
  signal: AbortSignal,
): Promise<Exclude<Attempt, { kind: 'params_refused' }>> {
  const first = await attempt(binding, clientVersion, params, signal);
  if (first.kind !== 'params_refused') return first;
  if (params.knownApprovalReasons === undefined) {
    return { kind: 'answered', result: PARAMS_REFUSED };
  }
  signal.throwIfAborted();
  const { knownApprovalReasons: _knownApprovalReasons, ...withoutReasons } =
    params;
  void _knownApprovalReasons;
  const second = await attempt(binding, clientVersion, withoutReasons, signal);
  return second.kind === 'params_refused'
    ? { kind: 'answered', result: PARAMS_REFUSED }
    : second;
}

export async function publishReviewOverWebCore(
  publication: WebCoreReviewPublication,
  signal: AbortSignal,
): Promise<ReviewPublishResult> {
  let binding: WebCoreBindingOptions;
  let clientVersion: string;
  try {
    binding = await webCoreBinding();
    clientVersion = app.getVersion();
  } catch (error) {
    logUnavailable('setup', error);
    return { status: 'unavailable', reason: 'flag_off' };
  }
  const params: PublishParams = {
    owner: publication.owner,
    pr: publication.pr,
    reviewedHead: publication.reviewedHead,
    reviewedUncommitted: publication.reviewedUncommitted,
    payload: publication.payload,
    approvalFacts: publication.approvalFacts,
    executionRef: publication.executionRef,
    knownApprovalReasons: [...REVIEW_APPROVAL_REASONS],
    _meta: { idempotencyKey: reviewPublishWireKey(publication.idempotencyKey) },
  };
  const first = await attemptNegotiated(binding, clientVersion, params, signal);
  if (first.kind === 'answered') return first.result;
  signal.throwIfAborted();
  const second = await attemptNegotiated(
    binding,
    clientVersion,
    params,
    signal,
  );
  if (second.kind === 'answered') {
    return second.result.status === 'unavailable'
      ? { status: 'failed', reason: 'outcome_unknown' }
      : second.result;
  }
  return { status: 'failed', reason: 'outcome_unknown' };
}

export async function runPublishReviewHostAction(
  inputs: PublishReviewRequestInputs,
  caller: PipelineHostActionCaller,
  signal: AbortSignal,
): Promise<PipelineHostActionResult> {
  const owner = portableOwner(caller.executionContext);
  if (owner === null)
    return settled({ status: 'unavailable', reason: 'no_org_connection' });
  return settled(
    await publishReviewOverWebCore(
      {
        owner,
        pr: inputs.pr,
        reviewedHead: inputs.reviewedHead,
        reviewedUncommitted: inputs.reviewedUncommitted,
        payload: inputs.payload,
        approvalFacts: inputs.approvalFacts,
        executionRef: caller.executionId,
        idempotencyKey: caller.idempotencyKey,
      },
      signal,
    ),
  );
}
