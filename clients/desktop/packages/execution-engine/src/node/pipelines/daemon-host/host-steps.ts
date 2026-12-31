import type { PipelineHostStepSettlement } from '@canopy/core-runtime/node/pipeline/host';
import {
  WorkerPipelineHostActionRequestSchema,
  type WorkerPipelineHostActionRequest,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostStepValues,
} from '@canopy/protocol/canopy-core';
import {
  EVERY_PIPELINE_HOST_ACTION,
  PIPELINE_NEEDS_DESKTOP_MESSAGE,
} from '@canopy/execution-engine/pipelines/host-actions';
import type { PipelineChatSendRecord } from '@canopy/execution-engine/types/pipeline';
import { PUBLISH_REVIEW_PAYLOAD_MAX_BYTES } from '@canopy/execution-engine/pipelines/host-publish-review';
import { PIPELINE_SESSION_MAX_PLAINTEXT_BYTES } from '@canopy/protocol/pipeline-relay';
import type {
  PipelineHostActionCaller,
  PipelineHostActionControls,
  PipelineHostActionRequest,
  PipelineHostActionResult,
  PipelineHostRunResult,
  PipelineHostActions,
} from '../executor/types';
import {
  deriveHostPathOutputs,
  fromPortableHostResult,
  hostAttachmentCopies,
  hostPathsOf,
  hostRequestEnvelope,
  portableHostActionRequest,
  UNPORTABLE_HOST_RESULT,
  withHostAttachmentCopies,
  withSendHostPaths,
  type SendHostPaths,
} from '../host-request-portable';

export const HOST_REQUEST_MAX_BYTES =
  PIPELINE_SESSION_MAX_PLAINTEXT_BYTES - 64 * 1024;

if (PUBLISH_REVIEW_PAYLOAD_MAX_BYTES + 64 * 1024 > HOST_REQUEST_MAX_BYTES) {
  throw new Error(
    'The github-publish-review payload limit must stay below the daemon host request limit.',
  );
}

export const DAEMON_HOST_STEP_FINALIZE_GRACE_MS = 5_000;

const DEADLINE_CLOCK_SLACK_MS = 1_000;

export interface DaemonHostStepChannel {
  raise(request: WorkerPipelineHostRequest): void;
  withdraw(executionId: string, requestId: string): void;
}

export type DaemonDelegatedChildRequest = Extract<
  WorkerPipelineHostActionRequest,
  { action: 'run-pipeline' }
>;

export interface DaemonHostStepPort extends PipelineHostActions {
  delegateChild(
    request: DaemonDelegatedChildRequest,
    caller: PipelineHostActionCaller,
    signal: AbortSignal,
    controls?: PipelineHostActionControls,
  ): Promise<PipelineHostActionResult>;
  settle(requestId: string, settlement: PipelineHostStepSettlement): void;
  close(): void;
}

const INVALID_CHAT_SEND: PipelineChatSendRecord =
  Object.freeze<PipelineChatSendRecord>({
    version: 1,
    address: { kind: 'project', projectId: '', taskId: '', chatId: '' },
    userMessageId: '',
    state: 'sent',
    chatCreated: false,
    acceptedAt: '',
  });

const NEEDS_DESKTOP: PipelineHostActionResult = {
  status: 'failure',
  failureReason: 'needs_desktop',
  error: PIPELINE_NEEDS_DESKTOP_MESSAGE,
  outputs: {},
};

const SEND_TOO_LARGE: PipelineHostActionResult = {
  status: 'failure',
  failureReason: 'validation_failed',
  error:
    'This message and its file paths are too large together. Send less text or fewer files.',
  outputs: {},
};

const WITHDRAWN_MESSAGE = 'The workflow host step was withdrawn.';

interface WaitingCall {
  settle(settlement: PipelineHostStepSettlement): void;
  close(): void;
}

interface SettlementExtras {
  readonly pathOutputs: Readonly<Record<string, string>>;
  readonly errorMessage?: string;
  readonly invalidChatSend?: PipelineChatSendRecord;
}

function extrasOf(
  values: WorkerPipelineHostStepValues | null,
  derivedPathOutputs: Readonly<Record<string, string>> = {},
): SettlementExtras {
  return {
    pathOutputs: values?.pathOutputs ?? derivedPathOutputs,
    ...(values?.errorMessage !== undefined && {
      errorMessage: values.errorMessage,
    }),
    ...(values?.invalidChatSend && { invalidChatSend: INVALID_CHAT_SEND }),
  };
}

interface HostStepFiles {
  readonly action: string;
  readonly dir: string | null;
}

async function extrasFor(
  settlement: Extract<PipelineHostStepSettlement, { kind: 'settled' }>,
  files: HostStepFiles,
): Promise<SettlementExtras> {
  if (settlement.values !== null) return extrasOf(settlement.values);
  return extrasOf(
    null,
    await deriveHostPathOutputs(
      files.action,
      settlement.result.status === 'paused'
        ? undefined
        : settlement.result.files,
      files.dir,
    ),
  );
}

async function finalizedResult(
  settlement: PipelineHostStepSettlement,
  files: HostStepFiles,
): Promise<PipelineHostActionResult | undefined> {
  if (
    settlement.kind !== 'settled' ||
    settlement.values?.timeout !== 'finalized'
  )
    return undefined;
  try {
    const result = fromPortableHostResult(
      settlement.result,
      await extrasFor(settlement, files),
    );
    return result.status === 'paused' ? undefined : result;
  } catch {
    return undefined;
  }
}

export interface DaemonHostStepPortOptions {
  readonly carryAttachments?: boolean;
  readonly carryHostPaths?: boolean;
}

export function createDaemonHostStepPort(
  channel: DaemonHostStepChannel,
  options: DaemonHostStepPortOptions = {},
): DaemonHostStepPort {
  const waiting = new Map<string, WaitingCall>();
  const crossing = (
    request: PipelineHostActionRequest,
  ):
    | {
        readonly kind: 'ready';
        readonly portable: WorkerPipelineHostActionRequest;
      }
    | {
        readonly kind: 'copy';
        readonly portable: WorkerPipelineHostActionRequest;
        readonly attachments: readonly string[];
      }
    | {
        readonly kind: 'refused';
        readonly result: PipelineHostActionResult;
      } => {
    const portable = portableHostActionRequest(request);
    if (portable === null)
      return { kind: 'refused', result: UNPORTABLE_HOST_RESULT };
    const hostPaths: SendHostPaths = hostPathsOf(request) ?? {};
    if (options.carryHostPaths === true && Object.keys(hostPaths).length > 0) {
      const carried = withSendHostPaths(portable, hostPaths);
      if (carried === null)
        return { kind: 'refused', result: UNPORTABLE_HOST_RESULT };
      return Buffer.byteLength(JSON.stringify(carried), 'utf8') >
        HOST_REQUEST_MAX_BYTES
        ? { kind: 'refused', result: SEND_TOO_LARGE }
        : { kind: 'ready', portable: carried };
    }
    const { attachments, ...others } = hostPaths;
    if (
      Object.values(others).some(
        (paths) => paths !== undefined && paths.length > 0,
      )
    )
      return { kind: 'refused', result: UNPORTABLE_HOST_RESULT };
    if (attachments === undefined || attachments.length === 0)
      return { kind: 'ready', portable };
    if (options.carryAttachments !== true)
      return { kind: 'refused', result: UNPORTABLE_HOST_RESULT };
    return { kind: 'copy', portable, attachments };
  };
  const withCopies = async (
    portable: WorkerPipelineHostActionRequest,
    attachments: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly portable: WorkerPipelineHostActionRequest }
    | { readonly ok: false; readonly result: PipelineHostActionResult }
  > => {
    const copies = await hostAttachmentCopies(attachments);
    if (!copies.ok)
      return {
        ok: false,
        result: {
          status: 'failure',
          failureReason: 'validation_failed',
          error: copies.message,
          outputs: {},
        },
      };
    const carried = withHostAttachmentCopies(portable, copies.files);
    if (carried === null) return { ok: false, result: UNPORTABLE_HOST_RESULT };
    if (
      Buffer.byteLength(JSON.stringify(carried), 'utf8') >
      HOST_REQUEST_MAX_BYTES
    )
      return {
        ok: false,
        result: {
          status: 'failure',
          failureReason: 'validation_failed',
          error:
            'This message and its attachments are too large together for a cloud run. Send less text or fewer files.',
          outputs: {},
        },
      };
    return { ok: true, portable: carried };
  };
  const raiseCall = (
    portable: WorkerPipelineHostActionRequest,
    action: string,
    caller: PipelineHostActionCaller,
    signal: AbortSignal,
    controls: PipelineHostActionControls | undefined,
  ): Promise<PipelineHostRunResult> => {
    const requestId = caller.idempotencyKey;
    const { executionId } = caller;
    if (waiting.has(requestId)) return Promise.resolve(UNPORTABLE_HOST_RESULT);
    let resolveFinalized: (
      result:
        | PipelineHostActionResult
        | undefined
        | Promise<PipelineHostActionResult | undefined>,
    ) => void = () => undefined;
    const finalized = new Promise<PipelineHostActionResult | undefined>(
      (resolve) => {
        resolveFinalized = resolve;
      },
    );
    controls?.registerTimeoutFinalizer(() => finalized);
    const drainSetup =
      options.carryHostPaths === true &&
      portable.action === 'create-worktree' &&
      portable.setup === 'run_and_wait' &&
      controls?.registerCancellationDrain !== undefined &&
      !signal.aborted;
    if (drainSetup)
      controls?.registerCancellationDrain?.(finalized.then(() => undefined));
    const files: HostStepFiles = {
      action,
      dir: controls?.artifactsDir ?? null,
    };
    return new Promise<PipelineHostRunResult>((resolve, reject) => {
      let done = false;
      let atDeadline = false;
      let held: PipelineHostStepSettlement | null = null;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        done = true;
        if (waiting.get(requestId) === call) waiting.delete(requestId);
        signal.removeEventListener('abort', aborted);
        if (grace !== undefined) clearTimeout(grace);
      };
      const call: WaitingCall = {
        settle(settlement): void {
          if (done) return;
          if (atDeadline) {
            finish();
            resolveFinalized(finalizedResult(settlement, files));
            return;
          }
          if (settlement.kind === 'unavailable') {
            finish();
            resolveFinalized(undefined);
            resolve(NEEDS_DESKTOP);
            return;
          }
          if (settlement.values && settlement.values.timeout !== 'none') {
            held = settlement;
            return;
          }
          finish();
          resolveFinalized(undefined);
          void extrasFor(settlement, files).then(
            (extras) => {
              try {
                resolve(fromPortableHostResult(settlement.result, extras));
              } catch (error) {
                reject(
                  error instanceof Error ? error : new Error(WITHDRAWN_MESSAGE),
                );
              }
            },
            (error: unknown) => {
              reject(
                error instanceof Error ? error : new Error(WITHDRAWN_MESSAGE),
              );
            },
          );
        },
        close(): void {
          if (done) return;
          finish();
          resolveFinalized(undefined);
          if (!atDeadline) reject(new Error(WITHDRAWN_MESSAGE));
        },
      };
      function aborted(): void {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error(WITHDRAWN_MESSAGE));
        if (
          controls &&
          Date.now() >=
            controls.deadlineAt - (drainSetup ? 0 : DEADLINE_CLOCK_SLACK_MS)
        ) {
          if (held) {
            const settled = held;
            finish();
            resolveFinalized(finalizedResult(settled, files));
            return;
          }
          atDeadline = true;
          grace = setTimeout(() => {
            if (done) return;
            if (!drainSetup) {
              finish();
              resolveFinalized(undefined);
            }
            channel.withdraw(executionId, requestId);
          }, DAEMON_HOST_STEP_FINALIZE_GRACE_MS);
          return;
        }
        if (drainSetup && !held) {
          atDeadline = true;
          channel.withdraw(executionId, requestId);
          return;
        }
        const settledEarlier = held !== null;
        finish();
        resolveFinalized(undefined);
        if (!settledEarlier) channel.withdraw(executionId, requestId);
      }
      waiting.set(requestId, call);
      if (signal.aborted) {
        aborted();
        return;
      }
      signal.addEventListener('abort', aborted, { once: true });
      channel.raise(hostRequestEnvelope(portable, caller, controls));
    });
  };
  return {
    support: {
      hostName: 'the background workflow service',
      actions: EVERY_PIPELINE_HOST_ACTION,
    },
    run(request, caller, signal, controls): Promise<PipelineHostRunResult> {
      const crossed = crossing(request);
      switch (crossed.kind) {
        case 'refused':
          return Promise.resolve(crossed.result);
        case 'ready':
          return raiseCall(
            crossed.portable,
            request.action,
            caller,
            signal,
            controls,
          );
        case 'copy':
          return withCopies(crossed.portable, crossed.attachments).then(
            (carried) => {
              if (!carried.ok) return carried.result;
              if (signal.aborted)
                return Promise.reject(
                  signal.reason instanceof Error
                    ? signal.reason
                    : new Error(WITHDRAWN_MESSAGE),
                );
              return raiseCall(
                carried.portable,
                request.action,
                caller,
                signal,
                controls,
              );
            },
          );
      }
    },
    delegateChild(request, caller, signal, controls) {
      const parsed = WorkerPipelineHostActionRequestSchema.safeParse(request);
      if (
        !parsed.success ||
        Buffer.byteLength(JSON.stringify(parsed.data), 'utf8') >
          HOST_REQUEST_MAX_BYTES
      )
        return Promise.resolve({
          status: 'failure',
          failureReason: 'validation_failed',
          error:
            "This child workflow can't be handed to its target: its target, inputs or definition are not valid or too large.",
          outputs: {},
        });
      return raiseCall(
        parsed.data,
        request.action,
        caller,
        signal,
        controls,
      ).then((result) =>
        result.status === 'paused' ? UNPORTABLE_HOST_RESULT : result,
      );
    },
    settle(requestId, settlement): void {
      waiting.get(requestId)?.settle(settlement);
    },
    close(): void {
      for (const call of [...waiting.values()]) call.close();
      waiting.clear();
    },
  };
}
