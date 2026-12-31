import type {
  ScriptRunTracking,
  StoppedScriptRun,
} from '@canopy/core-runtime/node/script/execution';
import type {
  WorkerScriptExecuteResult,
  WorkerScriptExecution,
} from '@canopy/protocol/canopy-core';
import type { ExternalScriptRuns } from './script-runner';

export interface DaemonScriptRunEntry {
  readonly signal: AbortSignal;
  fenced(): boolean;
  markStarted(): void;
  settle(result: WorkerScriptExecuteResult): void;
  end(): void;
}

interface Entry {
  readonly tracking: ScriptRunTracking & { runId: string };
  readonly abort: AbortController;
  started: boolean;
  result: WorkerScriptExecuteResult | null;
  readonly ended: Promise<void>;
  finish(): void;
}

function worktreeKey(projectId: string, worktreeId: string): string {
  return JSON.stringify([projectId, worktreeId]);
}

function sameScript(
  tracking: ScriptRunTracking,
  target: ScriptRunTracking,
): boolean {
  return (
    tracking.projectId === target.projectId &&
    tracking.worktreeId === target.worktreeId &&
    tracking.scriptKey === target.scriptKey &&
    (tracking.kind ?? 'script') === (target.kind ?? 'script')
  );
}

export class DaemonScriptRuns implements ExternalScriptRuns {
  private readonly entries = new Set<Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly draining = new Map<string, number>();
  private readonly drainingMatching = new Set<{
    readonly worktree: string;
    readonly admits: (tracking: ScriptRunTracking) => boolean;
  }>();

  constructor(
    private readonly options: {
      readonly sweep: (
        projectId: string,
        worktreeId: string,
        include?: (execution: WorkerScriptExecution) => boolean,
      ) => Promise<void>;
      readonly cancelSetup?: (
        projectId: string,
        worktreeId: string,
      ) => Promise<void>;
    },
  ) {}

  begin(tracking: ScriptRunTracking & { runId: string }): DaemonScriptRunEntry {
    let finish = (): void => undefined;
    const entry: Entry = {
      tracking,
      abort: new AbortController(),
      started: false,
      result: null,
      ended: new Promise<void>((resolve) => {
        finish = resolve;
      }),
      finish: (): void => finish(),
    };
    this.entries.add(entry);
    return {
      signal: entry.abort.signal,
      fenced: (): boolean => {
        const worktree = worktreeKey(tracking.projectId, tracking.worktreeId);
        return (
          entry.abort.signal.aborted ||
          this.draining.has(worktree) ||
          Array.from(this.drainingMatching).some(
            (fence) => fence.worktree === worktree && fence.admits(tracking),
          )
        );
      },
      markStarted: (): void => {
        if (entry.started || !this.entries.has(entry)) return;
        entry.started = true;
        this.notify();
      },
      settle: (result): void => {
        entry.result = result;
      },
      end: (): void => {
        if (!this.entries.delete(entry)) return;
        entry.finish();
        if (entry.started) this.notify();
      },
    };
  }

  list(): ScriptRunTracking[] {
    return this.started().map((entry) => entry.tracking);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  async stopRun(
    target: ScriptRunTracking & { runId: string },
  ): Promise<StoppedScriptRun | null> {
    const [stopped] = await this.stopEntries(
      this.started().filter(
        (entry) =>
          sameScript(entry.tracking, target) &&
          entry.tracking.runId === target.runId,
      ),
    );
    return stopped ?? null;
  }

  async drainMatching(
    target: { projectId: string; worktreeId: string },
    shouldDrain: (tracking: ScriptRunTracking) => boolean,
  ): Promise<StoppedScriptRun[]> {
    const { projectId, worktreeId } = target;
    const fence = {
      worktree: worktreeKey(projectId, worktreeId),
      admits: shouldDrain,
    };
    this.drainingMatching.add(fence);
    try {
      await this.options.cancelSetup?.(projectId, worktreeId);
      await this.options.sweep(projectId, worktreeId, (execution) =>
        shouldDrain({
          projectId,
          worktreeId,
          scriptKey: execution.script.scriptKey,
          runId: execution.executionId,
          script: execution.script,
          invocation: execution.invocation,
        }),
      );
      const matching = this.inWorktree(projectId, worktreeId).filter((entry) =>
        shouldDrain(entry.tracking),
      );
      const stopped = await this.stopEntries(matching);
      return stopped.filter((_run, index) => matching[index]?.started === true);
    } finally {
      this.drainingMatching.delete(fence);
    }
  }

  async drainWorktree(projectId: string, worktreeId: string): Promise<void> {
    const key = worktreeKey(projectId, worktreeId);
    this.draining.set(key, (this.draining.get(key) ?? 0) + 1);
    try {
      await this.options.sweep(projectId, worktreeId);
      await this.stopEntries(this.inWorktree(projectId, worktreeId));
    } finally {
      const remaining = (this.draining.get(key) ?? 1) - 1;
      if (remaining > 0) this.draining.set(key, remaining);
      else this.draining.delete(key);
    }
  }

  stopAll(): void {
    this.entries.forEach((entry) => entry.abort.abort());
  }

  private started(): Entry[] {
    return Array.from(this.entries).filter((entry) => entry.started);
  }

  private inWorktree(projectId: string, worktreeId: string): Entry[] {
    return Array.from(this.entries).filter(
      (entry) =>
        entry.tracking.projectId === projectId &&
        entry.tracking.worktreeId === worktreeId,
    );
  }

  private async stopEntries(entries: Entry[]): Promise<StoppedScriptRun[]> {
    entries.forEach((entry) => entry.abort.abort());
    await Promise.all(entries.map((entry) => entry.ended));
    return entries.map((entry): StoppedScriptRun => ({
      response: {
        success: false,
        exitCode: entry.result?.exitCode ?? null,
        output: '',
        timedOut: entry.result?.timedOut ?? false,
        durationMs: entry.result?.durationMs ?? 0,
      },
      tracking: entry.tracking,
    }));
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }
}
