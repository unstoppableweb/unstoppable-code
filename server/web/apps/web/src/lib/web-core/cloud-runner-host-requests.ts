// ---------------------------------------------------------------------------
// Settling a cloud runner's host and owner requests (CAN-6170, plan CP-20).
//
// The web core is a cloud run's owner, so it holds the runner's
// `worker.pipeline.hostRequests` subscription and answers every request:
//
// - Host actions (`runs.using: host`) settle through the cloud host actions
//   the web core runs for the run: `create-worktree` and `move-to-group`
//   (CAN-6780, `cloudRunHostActions`), and the project and chat steps
//   (CAN-6857, `cloudRunHostStepActions`). `create-bot-entry`, and an
//   action the protocol does not know, settle `unsupported_action`.
// - Owner requests (`owner.*`) settle with the run's owner answers, which
//   the caller passes in: `owner.plan.*` keep a plan run's writes as cloud
//   plan revisions (CAN-6327, `cloudRunPlanAnswers`), and
//   `owner.model.routing`, `invocation` and `release` name a model route by
//   id (CAN-6375, `cloudRunModelAnswers`), and `owner.model.policy`,
//   `policyRefusal` and `owner.claude.modAdmission` answer from the run
//   owner's model policy (`cloudRunModelPolicyAnswers`), and
//   `owner.ledger.open` and `close` open an attempt in the run owner's cloud
//   Ledger (CAN-6422, `cloudRunLedgerAnswers`). The Ledger tool requests are
//   the runner's own (part 3c). Each one with no answer settles as a typed
//   `unsupported_action` failure carrying no value; the runner's host decides
//   what the step does with it.
//
// A new subscriber gets every pending request again (CAN-5771), so a client
// that reattaches resubscribes and answers what is still open; a repeated
// answer is `already_settled`.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  WORKER_PIPELINE_HOST_ACTIONS,
  WorkerPipelineHostRequestsItemSchema,
  isWorkerPipelineHostWithdrawal,
  isWorkerPipelineOwnerAction,
  type WorkerPipelineHostActionRequest,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import type { CloudRunnerClient } from './cloud-runner-client';
import type { CloudRunnerStreamHandle } from './cloud-runner-binding';
import type { CloudOwnerAnswers } from './cloud-run-plans';

type HostAction = (typeof WORKER_PIPELINE_HOST_ACTIONS)[number];

/**
 * A cloud host action: settles one host step for a cloud run. `signal`
 * aborts when the runner withdraws the request; an action makes no change
 * after it.
 */
/**
 * Why a settlement's signal aborted: its runner withdrew the request, or the
 * stream that delivered it ended (a reattach or a handoff), after which a
 * later subscriber gets the request again.
 */
export const CLOUD_HOST_REQUEST_WITHDRAWN = 'withdrawn';
export const CLOUD_HOST_REQUEST_STREAM_ENDED = 'stream-ended';

export type CloudHostAction = (
  request: WorkerPipelineHostRequest,
  signal?: AbortSignal,
) => Promise<WorkerPipelineHostResult>;

/**
 * Host actions with no run to act for: `create-bot-entry`, which the cloud
 * always refuses, since the Orchestrator only runs in the desktop app (R4).
 * A run's own actions are built for it (`cloudRunHostStepActions`), since
 * each acts as the run's person.
 */
export const CLOUD_HOST_ACTIONS: Readonly<
  Partial<Record<HostAction, CloudHostAction>>
> = Object.freeze({
  'create-bot-entry': (request) =>
    Promise.resolve({
      status: 'failure',
      failureReason: 'unsupported_action',
      message: 'The Orchestrator only runs in the desktop app.',
      outputs: {
        bot_id:
          request.request.action === 'create-bot-entry'
            ? request.request.botId
            : '',
        task_id: '',
        chat_id: '',
        task_created: 'false',
        chat_created: 'false',
        group_id: '',
        group_created: 'false',
        grouped: 'false',
        not_grouped_reason: '',
      },
    }),
});

/** How the cloud names itself in an `unsupported_action` refusal. */
const CLOUD_HOST_NAME = 'a cloud run';

function failure(
  failureReason: 'unsupported_action',
  message: string,
): WorkerPipelineHostResult {
  return { status: 'failure', failureReason, message, outputs: {} };
}

function isHostAction(action: string): action is HostAction {
  return WORKER_PIPELINE_HOST_ACTIONS.some((known) => known === action);
}

function actionOf(request: WorkerPipelineHostActionRequest): string {
  return request.action;
}

/**
 * The web core's answer to one request. Never throws: a cloud host action
 * that fails settles as a redacted failure, as desktop's do.
 */
export async function settleCloudHostRequest(
  request: WorkerPipelineHostRequest,
  actions: Readonly<
    Partial<Record<HostAction, CloudHostAction>>
  > = CLOUD_HOST_ACTIONS,
  /** The owner requests the web core answers for the request's run. */
  owner: CloudOwnerAnswers = {},
  /** Aborts when the runner withdraws the request. */
  signal?: AbortSignal,
  /** Told about an error the redacted failure answers in its place. */
  onUnexpected?: (error: unknown) => void,
): Promise<WorkerPipelineHostResult> {
  const action = actionOf(request.request);
  if (isWorkerPipelineOwnerAction(action)) {
    const answer = owner[action];
    if (answer === undefined)
      return failure(
        'unsupported_action',
        `The cloud does not answer ${action} yet.`,
      );
    try {
      return await answer(request, signal);
    } catch (error) {
      onUnexpected?.(error);
      return {
        status: 'failure',
        failureReason: null,
        message: 'The cloud could not answer this workflow step.',
        outputs: {},
      };
    }
  }
  if (!isHostAction(action))
    return failure(
      'unsupported_action',
      `The cloud does not support the ${action} action.`,
    );
  const run = actions[action];
  if (run === undefined)
    return failure(
      'unsupported_action',
      `The ${action} step can't run in ${CLOUD_HOST_NAME}.`,
    );
  try {
    return await run(request, signal);
  } catch (error) {
    onUnexpected?.(error);
    return {
      status: 'failure',
      failureReason: null,
      message: 'The cloud could not run this workflow step.',
      outputs: {},
    };
  }
}

export interface FollowHostRequestsOptions {
  readonly client: Pick<CloudRunnerClient, 'hostRequests' | 'respond'>;
  /**
   * How each request is answered; the cloud settlement by default.
   * `signal` aborts when the runner withdraws the request.
   */
  readonly settle?: (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ) => Promise<WorkerPipelineHostResult>;
  /** Told about an answer the runner did not take. */
  readonly onError?: (error: unknown) => void;
}

/**
 * Holds the owner subscription for one runner attachment and answers every
 * request it carries, skipping those the runner withdrew. Resolves with the
 * stream's handle; the stream ends when the attachment does.
 */
export async function followCloudHostRequests(
  options: FollowHostRequestsOptions,
): Promise<CloudRunnerStreamHandle> {
  const { client } = options;
  const settle =
    options.settle ??
    ((request, signal) =>
      settleCloudHostRequest(request, CLOUD_HOST_ACTIONS, {}, signal));
  const withdrawn = new Set<string>();
  /** Each request being settled, aborted when the runner withdraws it. */
  const settling = new Map<string, AbortController>();
  /**
   * Once the stream ends or is closed, no answer is sent: a later
   * subscriber gets every pending request again. Every request still being
   * settled is aborted, so it makes no change no one waits for.
   */
  let ended = false;
  const endAll = (): void => {
    ended = true;
    for (const controller of settling.values())
      controller.abort(CLOUD_HOST_REQUEST_STREAM_ENDED);
    settling.clear();
  };
  const handle = await client.hostRequests({
    onItem: (raw) => {
      const parsed = WorkerPipelineHostRequestsItemSchema.safeParse(raw);
      if (!parsed.success) return;
      const item = parsed.data;
      if (isWorkerPipelineHostWithdrawal(item)) {
        withdrawn.add(item.requestId);
        settling.get(item.requestId)?.abort(CLOUD_HOST_REQUEST_WITHDRAWN);
        return;
      }
      const controller = new AbortController();
      settling.set(item.requestId, controller);
      void settle(item, controller.signal)
        .then((result) => {
          if (withdrawn.delete(item.requestId) || ended) return undefined;
          return client.respond(item.executionId, item.requestId, result);
        })
        .catch((error: unknown) => options.onError?.(error))
        .finally(() => {
          if (settling.get(item.requestId) === controller)
            settling.delete(item.requestId);
        });
    },
    onEnd: endAll,
  });
  return {
    acceptedCursor: handle.acceptedCursor,
    close: () => {
      endAll();
      handle.close();
    },
  };
}
