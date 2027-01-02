import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX,
  WorkerAgentClaudeWorkerApprovalCheckRequestSchema,
  WorkerAgentClaudeWorkerApprovalOpenRequestSchema,
  type WorkerAgentClaudeWorkerApprovalAllowance,
} from '@canopy/protocol/canopy-core';

import type { PlatformOperatingSystem } from '../../../platform/platform-services';
import { isHomePath } from '../approvals/home-path';
import {
  AgentHostRequestRefusedError,
  type AgentHostRequestBroker,
} from './broker';

const OPEN_DEADLINE_MS = 10_000;
const CHECK_DEADLINE_MS = 30_000;

export const CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE =
  'Approval check failed; denied by default.';
export const CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE =
  'Approval session is unavailable.';
export const CLAUDE_WORKER_APPROVAL_UNREADABLE_MESSAGE =
  'Invalid tool name or input.';

export const CLAUDE_WORKER_LEFT_FOLDER_MESSAGE =
  "This call starts from another folder than the one this helper began in, so it didn't run. Use a full path.";

export const APPROVAL_UNAVAILABLE_REASON = 'approval_unavailable';
export const APPROVAL_UNAVAILABLE_MESSAGE =
  "No one can approve this tool call right now, so it didn't run. Continue without it.";

export interface ClaudeWorkerApprovalSessionInit {
  readonly workerSessionId: string;
  readonly workspaceId?: string;
  readonly worktreeId?: string;
  readonly cwd: string;
  readonly mode: 'ask' | 'auto' | 'full-access';
  readonly planMode: boolean;
  readonly allowances: readonly WorkerAgentClaudeWorkerApprovalAllowance[];
}

export interface ClaudeWorkerToolCall {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolUseId?: string;
  readonly cwd?: string;
}

const READ_PATHS: ReadonlyMap<string, string> = new Map([
  ['Read', 'file_path'],
  ['NotebookRead', 'notebook_path'],
  ['Grep', 'path'],
  ['Glob', 'path'],
]);

function readsFromCurrentFolder(
  { toolName, toolInput }: ClaudeWorkerToolCall,
  os: PlatformOperatingSystem | null | undefined,
): boolean {
  const key = READ_PATHS.get(toolName);
  if (key === undefined) return false;
  const path: unknown = Reflect.get(Object(toolInput), key);
  if (path === undefined || path === null) return key === 'path';
  if (typeof path !== 'string') return false;
  const trimmed = path.trim();
  return !isAbsolute(trimmed) && !isHomePath(trimmed, os);
}

async function isSameFolder(
  folder: string | undefined,
  other: string,
): Promise<boolean> {
  if (folder === undefined) return false;
  const [first, second] = await Promise.all(
    [folder, other].map((each) => realpath(each).catch(() => undefined)),
  );
  return first !== undefined && first === second;
}

export interface ClaudeWorkerToolDecision {
  readonly decision: 'allow' | 'deny';
  readonly message?: string;
  readonly stopTurn?: true;
  readonly reason?: typeof APPROVAL_UNAVAILABLE_REASON;
}

export interface ClaudeWorkerApprovalSession {
  readonly workerSessionId: string;
  decide(
    call: ClaudeWorkerToolCall,
    signal?: AbortSignal,
  ): Promise<ClaudeWorkerToolDecision>;
  close(): Promise<void>;
}

export interface ClaudeWorkerToolApprovalPort {
  open(
    init: ClaudeWorkerApprovalSessionInit,
    signal?: AbortSignal,
  ): Promise<ClaudeWorkerApprovalSession>;
  close(): void;
}

function denied(message: string): ClaudeWorkerToolDecision {
  return { decision: 'deny', message };
}

function approvalUnavailable(): ClaudeWorkerToolDecision {
  return {
    decision: 'deny',
    message: APPROVAL_UNAVAILABLE_MESSAGE,
    reason: APPROVAL_UNAVAILABLE_REASON,
  };
}

export function createClaudeWorkerToolApprovalPort(
  broker: AgentHostRequestBroker,
  options: {
    openDeadlineMs?: number;
    checkDeadlineMs?: number;
    os?: PlatformOperatingSystem | null;
  } = {},
): ClaudeWorkerToolApprovalPort {
  const openDeadlineMs = options.openDeadlineMs ?? OPEN_DEADLINE_MS;
  const checkDeadlineMs = options.checkDeadlineMs ?? CHECK_DEADLINE_MS;
  const live = new Map<string, symbol>();
  let portClosed = false;
  let epoch = 0;
  let epochAbort = new AbortController();
  const stopWatchingOwner = broker.onOwnerLost(() => {
    epoch += 1;
    const ended = epochAbort;
    epochAbort = new AbortController();
    live.clear();
    ended.abort(new Error('The desktop owner went away.'));
  });

  const raiseSignal = (signal: AbortSignal | undefined): AbortSignal =>
    signal ? AbortSignal.any([signal, epochAbort.signal]) : epochAbort.signal;

  const closeOnOwner = async (workerSessionId: string): Promise<void> => {
    try {
      await broker.raise(
        { kind: 'claudeWorker.approval.close', workerSessionId },
        raiseSignal(undefined),
        { deadlineMs: openDeadlineMs },
      );
    } catch {}
  };

  return {
    async open(init, signal): Promise<ClaudeWorkerApprovalSession> {
      if (portClosed)
        throw new AgentHostRequestRefusedError(
          CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE,
        );
      const request = WorkerAgentClaudeWorkerApprovalOpenRequestSchema.parse({
        kind: 'claudeWorker.approval.open',
        workerSessionId: init.workerSessionId,
        ...(init.workspaceId !== undefined
          ? { workspaceId: init.workspaceId }
          : {}),
        ...(init.worktreeId !== undefined
          ? { worktreeId: init.worktreeId }
          : {}),
        cwd: init.cwd,
        mode: init.mode,
        planMode: init.planMode,
        allowances: [...new Set(init.allowances)],
      });
      const { workerSessionId } = request;
      if (live.has(workerSessionId))
        throw new AgentHostRequestRefusedError(
          'This Claude worker approval session is already open.',
        );
      if (live.size >= WORKER_AGENT_CLAUDE_WORKER_APPROVAL_SESSIONS_MAX)
        throw new AgentHostRequestRefusedError(
          'Too many Claude worker approval sessions are open.',
        );
      const token = Symbol(workerSessionId);
      live.set(workerSessionId, token);
      const openedEpoch = epoch;
      const ours = (): boolean =>
        epoch === openedEpoch && live.get(workerSessionId) === token;
      try {
        const result = await broker.raise(request, raiseSignal(signal), {
          deadlineMs: openDeadlineMs,
        });
        if (result.status === 'failure')
          throw new AgentHostRequestRefusedError(result.message);
        if (result.status !== 'claudeWorker.approval.opened')
          throw new AgentHostRequestRefusedError(
            `The desktop owner answered with an unexpected ${result.status} result.`,
          );
        signal?.throwIfAborted();
        if (portClosed || !ours())
          throw new AgentHostRequestRefusedError(
            CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE,
          );
      } catch (error) {
        if (ours()) {
          live.delete(workerSessionId);
          void closeOnOwner(workerSessionId);
        }
        throw error;
      }

      let closed = false;
      const unanswerable = (): boolean => portClosed || !ours();
      return {
        workerSessionId,
        async decide(call, callSignal): Promise<ClaudeWorkerToolDecision> {
          const leftFolder =
            init.mode !== 'full-access' &&
            readsFromCurrentFolder(call, options.os) &&
            !(await isSameFolder(call.cwd, init.cwd));
          if (closed) return denied(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
          if (unanswerable()) return approvalUnavailable();
          if (leftFolder) return denied(CLAUDE_WORKER_LEFT_FOLDER_MESSAGE);
          let parsed: ReturnType<
            typeof WorkerAgentClaudeWorkerApprovalCheckRequestSchema.safeParse
          >;
          try {
            parsed =
              WorkerAgentClaudeWorkerApprovalCheckRequestSchema.safeParse({
                kind: 'claudeWorker.approval.check',
                workerSessionId,
                toolName: call.toolName,
                toolInput: call.toolInput,
                ...(call.toolUseId !== undefined
                  ? { toolUseId: call.toolUseId }
                  : {}),
              });
          } catch {
            return denied(CLAUDE_WORKER_APPROVAL_UNREADABLE_MESSAGE);
          }
          if (!parsed.success)
            return denied(CLAUDE_WORKER_APPROVAL_UNREADABLE_MESSAGE);
          try {
            const result = await broker.raise(
              parsed.data,
              raiseSignal(callSignal),
              { deadlineMs: checkDeadlineMs },
            );
            if (callSignal?.aborted)
              return denied(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE);
            if (closed) return denied(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
            if (unanswerable()) return approvalUnavailable();
            if (result.status !== 'claudeWorker.approval.decision')
              return denied(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE);
            if (result.decision !== 'allow')
              return {
                decision: 'deny',
                message:
                  result.message ?? CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE,
                ...(result.stopTurn ? { stopTurn: true } : {}),
              };
            return { decision: 'allow' };
          } catch {
            if (callSignal?.aborted)
              return denied(CLAUDE_WORKER_APPROVAL_FAILED_MESSAGE);
            if (closed) return denied(CLAUDE_WORKER_APPROVAL_CLOSED_MESSAGE);
            return approvalUnavailable();
          }
        },
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          if (!ours()) return;
          live.delete(workerSessionId);
          await closeOnOwner(workerSessionId);
        },
      };
    },
    close(): void {
      portClosed = true;
      live.clear();
      stopWatchingOwner();
    },
  };
}
