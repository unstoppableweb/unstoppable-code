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

export const CLOUD_HOST_REQUEST_WITHDRAWN = 'withdrawn';
export const CLOUD_HOST_REQUEST_STREAM_ENDED = 'stream-ended';

export type CloudHostAction = (
  request: WorkerPipelineHostRequest,
  signal?: AbortSignal,
) => Promise<WorkerPipelineHostResult>;

export const CLOUD_HOST_ACTIONS: Readonly<
  Partial<Record<HostAction, CloudHostAction>>
> = Object.freeze({
  'create-bot-entry': (request) =>
    Promise.resolve({
      status: 'failure',
      failureReason: 'unsupported_action',
      message: 'Bots only run in the desktop app.',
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

export async function settleCloudHostRequest(
  request: WorkerPipelineHostRequest,
  actions: Readonly<
    Partial<Record<HostAction, CloudHostAction>>
  > = CLOUD_HOST_ACTIONS,
  owner: CloudOwnerAnswers = {},
  signal?: AbortSignal,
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
  readonly settle?: (
    request: WorkerPipelineHostRequest,
    signal: AbortSignal,
  ) => Promise<WorkerPipelineHostResult>;
  readonly onError?: (error: unknown) => void;
}

export async function followCloudHostRequests(
  options: FollowHostRequestsOptions,
): Promise<CloudRunnerStreamHandle> {
  const { client } = options;
  const settle =
    options.settle ??
    ((request, signal) =>
      settleCloudHostRequest(request, CLOUD_HOST_ACTIONS, {}, signal));
  const withdrawn = new Set<string>();
  const settling = new Map<string, AbortController>();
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
