import type {
  AgentRunRequest,
  AgentRunnerAdapter,
  DelegatedEventSink,
  DelegationStopReceipt,
} from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type { DelegationParent } from '@canopy/core-runtime/node/chat/delegation/parent';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import type {
  DelegateCapabilities,
  LoadedAgentItems,
} from './agent-turn-capabilities';
import type { DaemonTurnStarter } from './chat-turn-starter';
import type { DaemonDelegateLimit } from './project-turn-tools';
import type {
  DelegateToolRoute,
  DelegateToolRoutes,
} from './delegate-app-tools';
import type { AgentItems } from './delegate-agent-items';
import type { ChildFeed } from './delegate-feed';
import type { DaemonChildPaymentOutcome } from './delegated-child-payment';

export interface DaemonDelegatedChildParents {
  live(turnRunId: string): boolean;
  stopping(turnRunId: string): boolean;
  planning(turnRunId: string): boolean;
  storedMode(scope: WorkerAgentTurnScope): Promise<unknown>;
  runningMode(turnRunId: string): unknown;
  starter(
    scope: WorkerAgentTurnScope,
    messageId: string,
    turnRunId: string,
  ): Promise<DaemonTurnStarter>;
  readonly limit?: DaemonDelegateLimit;
  capabilities(
    child: StagedDaemonChild,
    provider: 'claude' | 'codex',
    cwd: string,
    signal: AbortSignal,
  ): Promise<DelegateCapabilities | undefined> | undefined;
  pay(
    child: StagedDaemonChild,
    signal: AbortSignal,
  ): Promise<DaemonChildPaymentOutcome>;
  revisionKey(scope: WorkerAgentTurnScope): string | null;
  secretsKept?(scope: WorkerAgentTurnScope): Promise<boolean>;
  hiding?(scope: WorkerAgentTurnScope, cwd: string): DaemonSecretHiding;
  cwd?(parent: AgentRunRequest['parent']): string | undefined;
  feed?(
    child: StagedDaemonChild,
    isLive: () => boolean,
  ): Promise<ChildFeed | undefined>;
  agentItems?(
    child: StagedDaemonChild,
    provider: 'claude' | 'codex',
    cwd: string,
    signal: AbortSignal,
  ): Promise<ChildAgentItems | undefined>;
  nested?(child: StagedDaemonChild): Promise<DelegationParent | undefined>;
  appTools?(
    child: StagedDaemonChild,
    allows: Parameters<DelegateToolRoutes>[1],
    signal: AbortSignal,
  ): Promise<DelegateToolRoute | undefined>;
}

export interface ChildAgentItems {
  readonly agent: string;
  readonly items: AgentItems;
  load(beside: DelegateCapabilities | undefined): Promise<LoadedAgentItems>;
}

export interface StagedDaemonChild {
  readonly request: AgentRunRequest;
  readonly sink: DelegatedEventSink;
  readonly turnRunId: string;
}

type Steer = NonNullable<AgentRunnerAdapter['steer']>;
type SteerRequest = Parameters<Steer>[1];
type SteerAnswer = ReturnType<Steer>;

export interface TakenDaemonChild extends StagedDaemonChild {
  bindSteer(steer: (request: SteerRequest) => SteerAnswer): void;
  finish(): void;
}

export function delegateLine(
  stage: DaemonChildStage,
  parent: AgentRunRequest['parent'],
):
  | {
      readonly root: AgentRunRequest['parent'];
      readonly within?: StagedDaemonChild;
    }
  | undefined {
  let current = parent;
  let within: StagedDaemonChild | undefined;
  while (current.parentDelegationId !== undefined) {
    const above = stage.running(
      current.parentDelegationId,
      current.parentRunGeneration,
    );
    if (
      !above ||
      above.request.task.allowNestedDelegation !== true ||
      above.request.route.harnessId !== current.harnessId ||
      above.request.parent.depth + 1 !== current.depth ||
      above.request.parent.chatId !== current.chatId ||
      above.request.parent.projectId !== current.projectId ||
      above.request.parent.worktreeId !== current.worktreeId ||
      (within && above.turnRunId !== within.turnRunId)
    )
      return undefined;
    within ??= above;
    current = above.request.parent;
  }
  return current.depth === 0
    ? { root: current, ...(within && { within }) }
    : undefined;
}

export interface DaemonChildTicket {
  ended(): boolean;
  lastSequence(): number;
  readonly finished: Promise<void>;
  stopped(limitMs: number): Promise<DelegationStopReceipt>;
  steer(request: SteerRequest): SteerAnswer;
}

interface Entry {
  readonly child: StagedDaemonChild;
  taken: boolean;
  ended: boolean;
  sequence: number;
  steer?: (request: SteerRequest) => SteerAnswer;
  readonly finished: Promise<void>;
  readonly finish: () => void;
}

export class DaemonChildStage {
  private readonly entries = new Map<string, Entry>();

  get size(): number {
    return this.entries.size;
  }

  stage(subagentRunId: string, child: StagedDaemonChild): DaemonChildTicket {
    if (this.entries.has(subagentRunId))
      throw new Error('This delegated run is already staged.');
    let settle: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const entry: Entry = {
      child: {
        ...child,
        sink: (event) => {
          if (event.event.type === 'terminal') entry.ended = true;
          entry.sequence = Math.max(entry.sequence, event.sequence);
          return child.sink(event);
        },
      },
      taken: false,
      ended: false,
      sequence: 0,
      finished,
      finish: () => {
        entry.steer = undefined;
        if (this.entries.get(subagentRunId) === entry)
          this.entries.delete(subagentRunId);
        settle();
      },
    };
    this.entries.set(subagentRunId, entry);
    return {
      ended: () => entry.ended,
      lastSequence: () => entry.sequence,
      finished,
      stopped: async (limitMs) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const gone = await Promise.race([
          finished.then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), limitMs);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
        return gone
          ? { stopped: true }
          : {
              stopped: false,
              error: {
                code: 'launch_uncertain',
                message: 'The delegated runner has not confirmed cancellation.',
                retryable: false,
              },
            };
      },
      steer: (request) =>
        entry.steer
          ? entry.steer(request)
          : Promise.resolve({
              kind: 'rejected',
              attemptId: request.attemptId,
              reason: 'The delegated turn is no longer active',
              fallback: 'ordinary',
            }),
    };
  }

  take(subagentRunId: string): TakenDaemonChild | undefined {
    const entry = this.entries.get(subagentRunId);
    if (!entry || entry.taken) return undefined;
    entry.taken = true;
    return {
      ...entry.child,
      bindSteer: (steer) => {
        if (this.entries.get(subagentRunId) === entry) entry.steer = steer;
      },
      finish: entry.finish,
    };
  }

  running(
    delegationId: string | undefined,
    runGeneration: number | undefined,
  ): StagedDaemonChild | undefined {
    for (const { child, taken, ended } of this.entries.values())
      if (
        taken &&
        !ended &&
        !child.request.signal.aborted &&
        child.request.delegationId === delegationId &&
        child.request.runGeneration === runGeneration
      )
        return child;
    return undefined;
  }

  discard(subagentRunId: string): void {
    const entry = this.entries.get(subagentRunId);
    if (entry && !entry.taken) entry.finish();
  }
}
