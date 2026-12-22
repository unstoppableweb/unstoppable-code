import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineOwnerRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9908: core-daemon's model-change hooks over its owner channel
 * (`worker.pipeline.hostRequests`, scope `core:chat-model-change`).
 *
 * Live provider sessions, Remote Control pairing guards, model-harness
 * assignments, and queued hook-chat updates live in Electron main while
 * `core-daemon` owns canonical chat state commits. Each `chat.set_model`
 * commit on `core-daemon` therefore:
 * - refuses before any I/O while no subscribed owner serves both hooks;
 * - calls `owner.chat.modelChange.prepare` before committing to check
 *   pairing/publication guards, live turn state, and harness assignment rules;
 * - calls `owner.chat.modelChange.apply` after an `applied` commit only,
 *   never on `already_applied` replays or rejections.
 */

const CHAT_MODEL_CHANGE_OWNER_SCOPE = 'core:chat-model-change';

export const CHAT_MODEL_CHANGE_OWNER_ACTIONS = [
  'owner.chat.modelChange.prepare',
  'owner.chat.modelChange.apply',
] as const;
type ChatModelChangeOwnerAction =
  (typeof CHAT_MODEL_CHANGE_OWNER_ACTIONS)[number];

export const CHAT_MODEL_CHANGE_PREPARE_DEADLINE_MS = 15_000;
export const CHAT_MODEL_CHANGE_APPLY_DEADLINE_MS = 30_000;

export type ChatModelChangeOwner = Pick<
  PipelineOwnerChannel,
  'broker' | 'ownerSubscribed'
>;

export type ChatModelChangePrepareRequest = Omit<
  Extract<
    WorkerPipelineOwnerRequest,
    { readonly action: 'owner.chat.modelChange.prepare' }
  >,
  'action'
>;

export type ChatModelChangePrepareResult = Extract<
  WorkerPipelineOwnerResult,
  { readonly kind: 'chat.modelChange.prepare' }
>;

export type ChatModelChangeApplyRequest = Omit<
  Extract<
    WorkerPipelineOwnerRequest,
    { readonly action: 'owner.chat.modelChange.apply' }
  >,
  'action'
>;

export interface DaemonChatModelChangeHooks {
  available(): boolean;
  prepare(
    request: ChatModelChangePrepareRequest,
  ): Promise<ChatModelChangePrepareResult>;
  apply(request: ChatModelChangeApplyRequest): Promise<boolean>;
}

export interface DaemonChatModelChangeHooksOptions {
  readonly owner: ChatModelChangeOwner | undefined;
  readonly onError?: (message: string, error: unknown) => void;
  readonly prepareDeadlineMs?: number;
  readonly applyDeadlineMs?: number;
}

function hooksUnavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'model_change_hooks_unavailable' },
    retry: { kind: 'never' },
  });
}

function canRaise(
  owner: ChatModelChangeOwner | undefined,
  action: ChatModelChangeOwnerAction,
): owner is ChatModelChangeOwner {
  return (
    owner !== undefined &&
    owner.ownerSubscribed() &&
    owner.broker.servesOwner(
      action,
      WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action],
    )
  );
}

async function raise(
  owner: ChatModelChangeOwner,
  request: WorkerPipelineOwnerRequest,
  deadlineMs: number,
): Promise<WorkerPipelineOwnerResult> {
  const settlement = await owner.broker.raiseOwner(
    {
      requestId: randomUUID(),
      executionId: CHAT_MODEL_CHANGE_OWNER_SCOPE,
      jobId: '_run',
      stepId: '_run',
      childExecutionId: null,
      attempt: 0,
      iteration: 0,
      owner: null,
      deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
      request,
    },
    AbortSignal.timeout(deadlineMs),
  );
  const { result } = settlement;
  if (result.status !== 'owner') {
    throw new Error(
      result.status === 'failure' && result.message
        ? result.message
        : `Chat model-change hook ${request.action} did not return an owner result.`,
    );
  }
  return result.value;
}

export function createDaemonChatModelChangeHooks(
  options: DaemonChatModelChangeHooksOptions,
): DaemonChatModelChangeHooks {
  const { owner } = options;
  const prepareDeadlineMs =
    options.prepareDeadlineMs ?? CHAT_MODEL_CHANGE_PREPARE_DEADLINE_MS;
  const applyDeadlineMs =
    options.applyDeadlineMs ?? CHAT_MODEL_CHANGE_APPLY_DEADLINE_MS;

  const available = (): boolean =>
    CHAT_MODEL_CHANGE_OWNER_ACTIONS.every((action) => canRaise(owner, action));

  return {
    available,
    prepare: async (request) => {
      if (!canRaise(owner, 'owner.chat.modelChange.prepare')) {
        throw hooksUnavailable(
          'Changing a chat model requires an active desktop owner serving chat model-change hooks.',
        );
      }
      try {
        const result = await raise(
          owner,
          { action: 'owner.chat.modelChange.prepare', ...request },
          prepareDeadlineMs,
        );
        if (result.kind !== 'chat.modelChange.prepare') {
          throw hooksUnavailable(
            'Chat model-change prepare hook returned an unexpected result.',
          );
        }
        return result;
      } catch (error) {
        if (error instanceof CanopyOperationError) throw error;
        throw hooksUnavailable(
          'The desktop owner could not verify this chat model change.',
        );
      }
    },
    apply: async (request) => {
      if (!canRaise(owner, 'owner.chat.modelChange.apply')) return false;
      try {
        const result = await raise(
          owner,
          { action: 'owner.chat.modelChange.apply', ...request },
          applyDeadlineMs,
        );
        return result.kind === 'chat.modelChange.apply' && result.applied;
      } catch (error) {
        options.onError?.('chat-model-change:apply', error);
        return false;
      }
    },
  };
}
