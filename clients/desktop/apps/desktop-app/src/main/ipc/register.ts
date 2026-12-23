import { toIpcRejection } from './app-error-rejection';
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import {
  recordIpcInvoke,
  runWithW5Caller,
} from '@canopy/desktop-shared/node/work-counters';
import { runRendererDeliveryBarriers } from '../lib/web-contents-send';
import { refuseOversizedIpcReply } from './ipc-reply-limit';
import { refusePairedComputerIds } from './paired-computer-id-guard';
import { refuseSparseArrays } from '@canopy/core-runtime/runtime/array-bounds';
import {
  runWithWorkflowScopeAccess,
  workflowScopeOfRequest,
  type WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';

export function registerIpcHandler<Args extends unknown[], Result>(
  channel: string,
  handler: (
    event: IpcMainInvokeEvent,
    ...args: Args
  ) => Result | Promise<Result>,
  options?: {
    onWorkflowScopeAccessDenied?: (
      error: WorkflowChatScopeAccessError,
    ) => Result;
  },
): void {
  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, (event, ...args: Args): Promise<Result> => {
    // Work counter only: an increment that never throws or reorders the call.
    recordIpcInvoke(channel);
    let settled: Promise<Result>;
    try {
      refuseSparseArrays('Invalid request', args);
      refusePairedComputerIds(channel, args);
      // CAN-8244 phase 01f1: a request naming a workflow assistant scope runs
      // only for the scope's pinned owner.
      const workflowScope = workflowScopeOfRequest(args[0]);
      settled = workflowScope
        ? runWithWorkflowScopeAccess(
            workflowScope,
            () => runWithW5Caller(channel, () => handler(event, ...args)),
            options?.onWorkflowScopeAccessDenied,
          )
        : Promise.resolve(
            runWithW5Caller(channel, () => handler(event, ...args)),
          );
    } catch (error) {
      settled = Promise.reject(toIpcRejection(channel, error, true));
    }
    // Messages held back for this renderer (coalesced chat state) are sent
    // before the reply, so a reply's continuation never runs ahead of a
    // commit published before the handler settled.
    const sender = event.sender;
    return settled
      .then((reply) => refuseOversizedIpcReply(channel, reply))
      .catch((error: unknown): never => {
        throw toIpcRejection(channel, error);
      })
      .finally(() => {
        runRendererDeliveryBarriers(sender, channel);
      });
  });
}

/**
 * Listens for a one-way message from a renderer. A message whose arguments
 * address a paired computer is dropped, as `registerIpcHandler` refuses such
 * a call (CAN-8065): nothing awaits a message, so there is no one to tell.
 * Returns a function that stops listening.
 */
export function onIpcMessage<Args extends unknown[]>(
  channel: string,
  listener: (event: IpcMainEvent, ...args: Args) => void,
): () => void {
  const guarded = (event: IpcMainEvent, ...args: Args): void => {
    try {
      refuseSparseArrays('Invalid request', args);
      refusePairedComputerIds(channel, args);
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
