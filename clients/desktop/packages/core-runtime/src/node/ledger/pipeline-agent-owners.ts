import {
  isSameLedgerGlobalOwner,
  type LedgerContainer,
} from '@canopy/protocol/canopy-core';

export interface LedgerPausedPipelineAgent {
  readonly agentSessionId: string;
  readonly displayName: string;
  readonly executionId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly container: LedgerContainer;
  readonly containerCreatedAt?: string;
  readonly checkpointId: string;
  readonly executionGeneration: number;
  readonly pausedAt: string | null;
}

export interface LedgerPipelineAgentSource {
  list(
    container: LedgerContainer,
    containerCreatedAt?: string,
  ): readonly LedgerPausedPipelineAgent[];
  find(agentSessionId: string): LedgerPausedPipelineAgent | undefined;
  withAdmission<T>(executionId: string, fn: () => Promise<T>): Promise<T>;
}

export function sameContainer(
  left: LedgerContainer,
  right: LedgerContainer,
): boolean {
  switch (left.kind) {
    case 'code_worktree':
      return (
        right.kind === 'code_worktree' &&
        left.workspaceId === right.workspaceId &&
        left.worktreeId === right.worktreeId
      );
    case 'cowork_entry':
      return (
        right.kind === 'cowork_entry' &&
        left.workspaceId === right.workspaceId &&
        left.entryId === right.entryId
      );
    case 'advisor_entry':
      return right.kind === 'advisor_entry' && left.entryId === right.entryId;
    case 'global':
      return (
        right.kind === 'global' &&
        isSameLedgerGlobalOwner(left.owner, right.owner)
      );
  }
}

export class LedgerPipelineAgentOwners implements LedgerPipelineAgentSource {
  private readonly paused = new Map<string, LedgerPausedPipelineAgent>();
  private readonly generations = new Map<string, number>();
  private readonly fences = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();

  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): LedgerPausedPipelineAgent[] {
    return Array.from(this.paused.values());
  }

  generation(executionId: string): number {
    return this.generations.get(executionId) ?? 0;
  }

  notePaused(
    agent: Omit<LedgerPausedPipelineAgent, 'executionGeneration'>,
  ): void {
    const executionGeneration = this.bump(agent.executionId);
    this.paused.set(agent.agentSessionId, { ...agent, executionGeneration });
    this.changed();
  }

  noteRunning(agentSessionId: string): void {
    if (this.paused.delete(agentSessionId)) this.changed();
  }

  retireExecution(
    executionId: string,
    checkpointIds?: readonly string[],
  ): void {
    const executionGeneration = this.bump(executionId);
    this.paused.forEach((agent, agentSessionId): void => {
      if (agent.executionId !== executionId) return;
      if (
        checkpointIds === undefined ||
        checkpointIds.includes(agent.checkpointId)
      ) {
        this.paused.delete(agentSessionId);
      } else {
        this.paused.set(agentSessionId, { ...agent, executionGeneration });
      }
    });
    this.changed();
  }

  pausedExecutionIds(): Set<string> {
    return new Set(
      Array.from(this.paused.values(), (agent) => agent.executionId),
    );
  }

  list(
    container: LedgerContainer,
    containerCreatedAt?: string,
  ): LedgerPausedPipelineAgent[] {
    return Array.from(this.paused.values()).filter(
      (agent) =>
        sameContainer(agent.container, container) &&
        (container.kind !== 'global' ||
          agent.containerCreatedAt === undefined ||
          agent.containerCreatedAt === containerCreatedAt),
    );
  }

  find(agentSessionId: string): LedgerPausedPipelineAgent | undefined {
    return this.paused.get(agentSessionId);
  }

  async withAdmission<T>(
    executionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.fences.get(executionId) ?? Promise.resolve();
    let release: () => void = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => held);
    this.fences.set(executionId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.fences.get(executionId) === tail)
        this.fences.delete(executionId);
    }
  }

  private changed(): void {
    this.listeners.forEach((listener): void => listener());
  }

  private bump(executionId: string): number {
    const next = this.generation(executionId) + 1;
    this.generations.set(executionId, next);
    return next;
  }
}

let defaultOwners: LedgerPipelineAgentOwners | undefined;

export function getLedgerPipelineAgentOwners(): LedgerPipelineAgentOwners {
  defaultOwners ??= new LedgerPipelineAgentOwners();
  return defaultOwners;
}

export function retireLedgerPipelineExecution(
  executionId: string,
  checkpointIds?: readonly string[],
): Promise<void> {
  const owners = getLedgerPipelineAgentOwners();
  return owners.withAdmission(executionId, () => {
    owners.retireExecution(executionId, checkpointIds);
    return Promise.resolve();
  });
}

export async function retireLedgerPipelineExecutionTree(
  executionId: string,
  nestedExecutions: (executionId: string) => Promise<readonly string[]>,
): Promise<void> {
  await retireLedgerPipelineExecution(executionId);
  const pending = getLedgerPipelineAgentOwners().pausedExecutionIds();
  pending.delete(executionId);
  const retired = new Set([executionId]);
  const queue = [executionId];
  while (pending.size > 0) {
    const next = queue.shift();
    if (next === undefined) return;
    const nested = await nestedExecutions(next).catch(
      (): readonly string[] => [],
    );
    for (const childId of nested) {
      if (retired.has(childId)) continue;
      retired.add(childId);
      await retireLedgerPipelineExecution(childId);
      pending.delete(childId);
      queue.push(childId);
    }
  }
}
