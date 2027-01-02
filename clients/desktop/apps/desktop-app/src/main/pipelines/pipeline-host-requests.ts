import type {
  WorkerPipelineHostRequest,
  WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import type {
  PipelineHostActionCaller,
  PipelineHostActionControls,
  PipelineHostRunResult,
  PipelineHostActions,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  fromPortableHostActionRequest,
  fromPortableHostResult,
  hostPathsOf,
  hostRequestEnvelope,
  portableHostActionRequest,
  portableOwner,
  toPortableHostResult,
  UNPORTABLE_HOST_RESULT,
  type SendHostPaths,
} from '@canopy/execution-engine/node/pipelines/host-request-portable';
import {
  EVERY_PIPELINE_HOST_ACTION,
  PIPELINE_NEEDS_DESKTOP_MESSAGE,
} from '@canopy/execution-engine/pipelines/host-actions';
import type { PipelineChatSendRecord } from '@canopy/execution-engine/types/pipeline';
import { peekDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';

interface InProcessHostCall {
  readonly host: PipelineHostActions;
  readonly caller: PipelineHostActionCaller;
  readonly controls: PipelineHostActionControls | undefined;
  readonly signal: AbortSignal;
  readonly hostPaths: SendHostPaths | undefined;
  error?: unknown;
  pathOutputs?: Record<string, string>;
  invalidChatSend?: PipelineChatSendRecord;
}

const calls = new Map<string, InProcessHostCall>();

const desktopHosts = new WeakMap<object, PipelineHostActions>();

export function registerDesktopPipelineHostActions(
  runtime: object,
  host: PipelineHostActions,
): void {
  desktopHosts.set(runtime, host);
}

export function desktopPipelineHostActionsOf(
  runtime: object,
): PipelineHostActions | undefined {
  return desktopHosts.get(runtime);
}

export function createWorkerPipelineHostActions(
  host: PipelineHostActions,
): PipelineHostActions {
  return {
    support: {
      hostName: 'the desktop app',
      actions: EVERY_PIPELINE_HOST_ACTION,
    },
    async run(
      request,
      caller,
      signal,
      controls,
    ): Promise<PipelineHostRunResult> {
      const portable = portableHostActionRequest(request);
      if (portable === null) return UNPORTABLE_HOST_RESULT;
      const broker = peekDesktopCanopyRuntime()?.pipelineHostRequests;
      if (!broker?.settled)
        return {
          status: 'failure',
          failureReason: 'needs_desktop',
          error: PIPELINE_NEEDS_DESKTOP_MESSAGE,
          outputs: {},
        };
      const requestId = caller.idempotencyKey;
      const call: InProcessHostCall = {
        host,
        caller,
        controls,
        signal,
        hostPaths: hostPathsOf(request),
      };
      calls.set(requestId, call);
      try {
        const result = await broker.raise(
          hostRequestEnvelope(portable, caller, controls),
          signal,
        );
        return fromPortableHostResult(result, {
          pathOutputs: call.pathOutputs ?? {},
          ...(call.invalidChatSend && {
            invalidChatSend: call.invalidChatSend,
          }),
          error: call.error,
        });
      } finally {
        if (calls.get(requestId) === call) calls.delete(requestId);
      }
    },
  };
}

const NOT_WAITING: WorkerPipelineHostResult = {
  status: 'failure',
  failureReason: 'not_found',
  message: 'This host request is no longer waiting.',
  outputs: {},
};

export async function applyPipelineHostRequest(
  request: WorkerPipelineHostRequest,
  signal: AbortSignal,
): Promise<WorkerPipelineHostResult> {
  const call = calls.get(request.requestId);
  if (
    call?.caller.executionId !== request.executionId ||
    portableOwner(call.caller.executionContext) !== request.owner
  )
    return NOT_WAITING;
  const hostRequest = fromPortableHostActionRequest(
    request.request,
    call.hostPaths,
  );
  if (hostRequest === null) return NOT_WAITING;
  try {
    const { portable, pathOutputs, invalidChatSend } = toPortableHostResult(
      await call.host.run(
        hostRequest,
        call.caller,
        AbortSignal.any([signal, call.signal]),
        call.controls,
      ),
    );
    call.pathOutputs = pathOutputs;
    if (invalidChatSend !== undefined) call.invalidChatSend = invalidChatSend;
    return portable;
  } catch (error) {
    call.error = error;
    throw error;
  }
}
