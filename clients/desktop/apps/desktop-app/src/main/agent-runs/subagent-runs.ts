import { randomUUID } from 'node:crypto';
import {
  WORKER_AGENT_SUBAGENT_FAILED_CODE,
  WORKER_AGENT_SUBAGENT_FAILED_MESSAGE,
  type WorkerAgentSubagentRunResult,
} from '@canopy/protocol/canopy-core';
import type { AgentRunRequest } from '@canopy/desktop-shared/node/delegation';
import type { CoreSubagentRunResult } from '@canopy/core-runtime/node/agent/turns';
import { WorkerAgentDelegationRefSchema } from '@canopy/protocol/canopy-core/worker/agent-subagent-dispatch';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { StagedAgentRun, discardStagedAgentRun } from './staged-agent-run';
import { TurnWorkerUnavailableError } from './turn-runs';
import { desktopSubagentWorker, stageSubagent } from './turn-worker-host';

export interface SubagentRunHandle {
  readonly subagentRunId: string;
  /** True once the daemon no longer runs the child, however it ended. */
  stop(): Promise<boolean>;
  readonly settled: Promise<CoreSubagentRunResult>;
}

type SubagentRuntime = NonNullable<
  ReturnType<typeof getActiveDesktopRuntimeIfAccepting>
>;

function parentOperationOf(
  runtime: SubagentRuntime,
  scope: { workspaceId: string; worktreeId: string; chatId: string },
  parent: {
    readonly parentTurnId: string | null | undefined;
    readonly delegation:
      | { delegationId: string; runGeneration: number }
      | undefined;
  },
): string | null {
  return (
    (parent.delegation
      ? runtime.subagentRuns.findLive(
          parent.delegation.delegationId,
          parent.delegation.runGeneration,
        )?.operationId
      : parent.parentTurnId
        ? runtime.chatTurnRuns.findLive(scope, parent.parentTurnId)?.operationId
        : undefined) ?? null
  );
}

/**
 * A child the daemon serves (daemonServesSubagent): its task, runner and
 * approval stay in daemon custody, and only operation lineage is kept here.
 */
export async function beginSubagentRun(
  request: AgentRunRequest,
): Promise<SubagentRunHandle> {
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime || request.signal.aborted)
    throw new TurnWorkerUnavailableError();
  const subagentRunId = randomUUID();
  const { parent, route } = request;
  const scope = {
    workspaceId: parent.projectId,
    worktreeId: parent.worktreeId,
    chatId: parent.chatId,
  };
  const delegationRef = WorkerAgentDelegationRefSchema.parse({
    runtimeGeneration: parent.runtimeGeneration,
    launchKey: request.launchKey,
    toolCallId: parent.toolCallId,
    depth: parent.depth,
    parentTurnId: parent.depth === 0 ? parent.userMessageId : null,
    parentDelegationId: parent.parentDelegationId ?? null,
    parentRunGeneration: parent.parentRunGeneration ?? null,
  });
  const { parentDelegationId, parentRunGeneration, parentTurnId } =
    delegationRef;
  const params = {
    subagentRunId,
    delegationId: request.delegationId,
    runGeneration: request.runGeneration,
    harnessId: route.harnessId,
    scope,
    delegationRef,
  };
  const { settled } = await runtime.subagentRuns.begin({
    params,
    origin: {
      kind: 'system',
      sourceId: `subagent:${route.harnessId.slice(0, 54)}`,
    },
    owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
    parentOperationId: parentOperationOf(runtime, scope, {
      parentTurnId,
      delegation:
        parentDelegationId && parentRunGeneration
          ? {
              delegationId: parentDelegationId,
              runGeneration: parentRunGeneration,
            }
          : undefined,
    }),
  });
  let stopping: Promise<boolean> | undefined;
  const stop = (): Promise<boolean> => {
    stopping ??= (async (): Promise<boolean> => {
      try {
        // Any answer means the child no longer runs: a stop that raced its
        // completion is a stop, not an uncertain one.
        await desktopSubagentWorker.run(
          { ...params, cancel: true as const },
          new AbortController().signal,
        );
        return true;
      } catch (error) {
        logMainProcessWarn(
          `[subagent-runs] The background service did not confirm a stop (${error instanceof Error ? error.name : typeof error}).`,
        );
        stopping = undefined;
        return false;
      }
    })();
    return stopping;
  };
  // The broker can retire a run by aborting its signal alone (quarantine,
  // close): that must stop the daemon child too.
  const onAbort = (): void => void stop();
  request.signal.addEventListener('abort', onAbort, { once: true });
  void settled.finally(() =>
    request.signal.removeEventListener('abort', onAbort),
  );
  // An abort that landed while begin was pending never fires the listener.
  if (request.signal.aborted) void stop();
  return { subagentRunId, settled, stop };
}

export interface BeginStagedSubagentRunRequest {
  delegationId: string;
  runGeneration: number;
  harnessId: string;
  scope: { workspaceId: string; worktreeId: string; chatId: string };
  /** The parent chat turn's user message id, when the parent is a chat turn. */
  parentTurnId: string | undefined;
  parentDelegation: { delegationId: string; runGeneration: number } | undefined;
}

export interface StagedSubagentRunHandle {
  readonly subagentRunId: string;
  execute<T>(fn: () => T | Promise<T>): Promise<T>;
  settle(status: 'completed' | 'failed' | 'cancelled'): void;
}

/**
 * A child the daemon does not serve yet: one managed generation as a
 * `core.agent.subagent.run` on the in-process worker (CAN-4115), a child of
 * the live run that started it. Recorded in main-op-ratchet-exceptions.json.
 */
export async function beginStagedSubagentRun(
  request: BeginStagedSubagentRunRequest,
): Promise<StagedSubagentRunHandle> {
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime) throw new TurnWorkerUnavailableError();
  const subagentRunId = randomUUID();
  const staged = new StagedAgentRun({ kind: 'subagent', runId: subagentRunId });
  let resolveSettlement: (result: WorkerAgentSubagentRunResult) => void = () =>
    undefined;
  const settlement = new Promise<WorkerAgentSubagentRunResult>((resolve) => {
    resolveSettlement = resolve;
  });
  let settled = false;
  const settle = (status: 'completed' | 'failed' | 'cancelled'): void => {
    if (settled) return;
    settled = true;
    resolveSettlement(
      status === 'failed'
        ? {
            subagentRunId,
            status,
            error: {
              code: WORKER_AGENT_SUBAGENT_FAILED_CODE,
              message: WORKER_AGENT_SUBAGENT_FAILED_MESSAGE,
            },
          }
        : { subagentRunId, status },
    );
  };
  stageSubagent(subagentRunId, { run: staged, settlement });
  const { parentDelegation, parentTurnId, scope } = request;
  let run: Awaited<ReturnType<typeof runtime.subagentRuns.begin>>;
  try {
    run = await runtime.subagentRuns.begin({
      params: {
        subagentRunId,
        delegationId: request.delegationId,
        runGeneration: request.runGeneration,
        harnessId: request.harnessId.slice(0, 64),
        scope,
      },
      origin: {
        kind: 'system',
        sourceId: `subagent:${request.harnessId.slice(0, 54)}`,
      },
      owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
      parentOperationId: parentOperationOf(runtime, scope, {
        parentTurnId,
        delegation: parentDelegation,
      }),
    });
  } catch (error) {
    discardStagedAgentRun(subagentRunId);
    throw error;
  }
  void run.settled.then((result) => {
    settle(result.status);
    if (!staged.closed) staged.close(new TurnWorkerUnavailableError());
    discardStagedAgentRun(subagentRunId);
  });
  return {
    subagentRunId,
    execute: (fn) => staged.execute(fn),
    settle,
  };
}
