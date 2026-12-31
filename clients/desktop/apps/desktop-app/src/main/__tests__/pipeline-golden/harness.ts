import { EventEmitter } from 'node:events';
import { windowAgentInterfacePort } from '../../agent-host-adapters/window-agent-interface-port';
import type { CanopyInjectedToolRuntime } from '../../canopy-tools/core';
import type { WorktreeActionRuntime } from '../../canopy-tools/worktree-actions';
import { GOLDEN_WORKSPACE_ID, GOLDEN_WORKTREE_ID } from './world';

export type GoldenIpcHandler = (event: unknown, ...args: unknown[]) => unknown;

const goldenIpcHandlers = new Map<string, GoldenIpcHandler>();

export function registerGoldenIpcHandler(
  channel: string,
  handler: GoldenIpcHandler,
): void {
  goldenIpcHandlers.set(channel, handler);
}

const LOCAL_WINDOW_SENDER = 1;

export function invokeIpc(
  channel: string,
  ...args: unknown[]
): Promise<unknown> {
  return invokeIpcFromSender(LOCAL_WINDOW_SENDER, channel, ...args);
}

export function invokeIpcFromSender(
  senderId: number,
  channel: string,
  ...args: unknown[]
): Promise<unknown> {
  const handler = goldenIpcHandlers.get(channel);
  if (!handler) throw new Error(`No IPC handler registered for ${channel}`);
  return Promise.resolve(handler({ sender: { id: senderId } }, ...args));
}

let toolUseSequence = 0;

export function goldenWorktreeActionRuntime(
  worktreePath: string,
  overrides: Partial<WorktreeActionRuntime> = {},
): WorktreeActionRuntime {
  return {
    projectId: GOLDEN_WORKSPACE_ID,
    worktreeId: GOLDEN_WORKTREE_ID,
    chatId: 'golden-chat',
    cwd: worktreePath,
    getWindow: () => null,
    interfacePort: windowAgentInterfacePort(() => null),
    ...overrides,
  };
}

export async function dispatchAgentAction(
  action: Record<string, unknown>,
  worktreeRuntime: WorktreeActionRuntime,
  signal?: AbortSignal,
): Promise<unknown> {
  const { executeDesktopAgentActionTool } =
    await import('../../agent-actions/desktop-surface');
  const runtime = {
    requestUserAnswers: () => Promise.resolve([]),
    loadScriptOutput: () => Promise.reject(new Error('unused')),
    worktreeActionRuntime: worktreeRuntime,
  } as unknown as CanopyInjectedToolRuntime;
  const result = await executeDesktopAgentActionTool(
    'dispatch_action',
    { action },
    runtime,
    {
      toolUseId: `golden-tool-${(toolUseSequence += 1)}`,
      ...(signal ? { signal } : {}),
    },
  );
  try {
    const parsed: unknown = JSON.parse(result.text);
    return { isError: result.isError ?? false, result: parsed };
  } catch {
    return { isError: result.isError ?? false, text: result.text };
  }
}

export function forkGoldenUtilityProcess(): EventEmitter {
  const child = new EventEmitter();
  const parentPort = new EventEmitter();
  let exited = false;
  const exit = (code: number): void => {
    if (exited) return;
    exited = true;
    setImmediate(() => child.emit('exit', code));
  };
  Object.assign(child, {
    pid: process.pid,
    postMessage: (message: unknown): void => {
      setImmediate(() => parentPort.emit('message', { data: message }));
    },
    kill: (): boolean => {
      exit(0);
      return true;
    },
  });
  Object.assign(parentPort, {
    postMessage: (message: unknown): void => {
      setImmediate(() => child.emit('message', message));
    },
  });
  void import('../../pipelines/process-host-worker').then(
    ({ startPipelineProcessHost }) =>
      startPipelineProcessHost(
        parentPort as unknown as Parameters<typeof startPipelineProcessHost>[0],
        exit,
      ),
  );
  return child;
}
