import { toIpcRejection } from './app-error-rejection';
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import {
  recordIpcInvoke,
  runWithW5Caller,
} from '@canopy/desktop-shared/node/work-counters';
import {
  refuseUnknownSendTime,
  runWithReturnedSendTime,
} from '../lib/unknown-send-time';
import { runRendererDeliveryBarriers } from '../lib/web-contents-send';
import { refuseGoneBridge } from './gone-bridge-guard';
import { refuseOversizedIpcReply } from './ipc-reply-limit';
import { refusePairedComputerIds } from './paired-computer-id-guard';
import { refuseChangeOfOtherProject } from './other-project-guard';
import { refusePairedWorkflowScopes } from './paired-workflow-scope-guard';
import { stoppedSendAnswer } from './stopped-send-answer';
import { refuseSparseArrays } from '@canopy/core-runtime/runtime/array-bounds';
import {
  runWithWorkflowScopeAccess,
  workflowScopeOfRequest,
  type WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import type { SecretCheckedChannel } from '../agent-secrets/secret-safe-view';

export function registerIpcHandler<Args extends unknown[], Result>(
  channel: SecretCheckedChannel<Result>,
  handler: (
    event: IpcMainInvokeEvent,
    ...args: Args
  ) => Result | Promise<Result>,
  options?: {
    beforePreflight?: (
      event: IpcMainInvokeEvent,
      ...args: Args
    ) => Result | undefined;
    isOwnComposerFrame?: (event: IpcMainInvokeEvent) => boolean;
    onWorkflowScopeAccessDenied?: (
      error: WorkflowChatScopeAccessError,
    ) => Result;
    onPairedScopeRefused?: (...args: Args) => Result;
    inWorkflowOrder?: (
      send: () => Promise<Result>,
      ...args: Args
    ) => Promise<Result>;
  },
): void {
  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, (event, ...args: Args): Promise<unknown> => {
    recordIpcInvoke(channel);
    let settled: Promise<Result>;
    try {
      refuseSparseArrays('Invalid request', args);
      refusePairedComputerIds(channel, args);
      refuseGoneBridge(channel, event.sender);
      refuseChangeOfOtherProject(channel, args);
      const early = options?.beforePreflight?.(event, ...args);
      if (early !== undefined) return Promise.resolve(early);
      try {
        refusePairedWorkflowScopes(channel, event.sender, args);
      } catch (error) {
        if (!options?.onPairedScopeRefused) throw error;
        return Promise.resolve(options.onPairedScopeRefused(...args));
      }
      const workflowScope = workflowScopeOfRequest(args[0]);
      const run = (): Result | Promise<Result> =>
        runWithReturnedSendTime(channel, event, args, () =>
          runWithW5Caller(channel, () => handler(event, ...args)),
        ) as Result | Promise<Result>;
      const refusal: Promise<unknown> | undefined = workflowScope
        ? undefined
        : refuseUnknownSendTime(
            channel,
            event,
            args,
            () => options?.isOwnComposerFrame?.(event) === true,
          );
      if (workflowScope) {
        const send = (): Promise<Result> =>
          runWithWorkflowScopeAccess(
            workflowScope,
            run,
            options?.onWorkflowScopeAccessDenied,
          );
        settled = options?.inWorkflowOrder
          ? options.inWorkflowOrder(send, ...args)
          : send();
      } else if (refusal)
        settled = refusal.then((refused) =>
          refused === undefined ? run() : (refused as Result),
        );
      else settled = Promise.resolve(run());
    } catch (error) {
      settled = Promise.reject(toIpcRejection(channel, error, true));
    }
    const sender = event.sender;
    return settled
      .then((reply) => refuseOversizedIpcReply(channel, reply))
      .catch(async (error: unknown) => {
        const answer = await stoppedSendAnswer(channel, args, sender, error);
        if (answer && !(answer instanceof Error)) return answer;
        throw toIpcRejection(channel, answer ?? error);
      })
      .finally(() => {
        runRendererDeliveryBarriers(sender, channel);
      });
  });
}

export function onIpcMessage<Args extends unknown[]>(
  channel: string,
  listener: (event: IpcMainEvent, ...args: Args) => void,
): () => void {
  const guarded = (event: IpcMainEvent, ...args: Args): void => {
    try {
      refuseSparseArrays('Invalid request', args);
      refusePairedComputerIds(channel, args);
      refusePairedWorkflowScopes(channel, event.sender, args);
    } catch {
      return;
    }
    listener(event, ...args);
  };
  ipcMain.on(channel, guarded);
  return (): void => {
    ipcMain.removeListener(channel, guarded);
  };
}
