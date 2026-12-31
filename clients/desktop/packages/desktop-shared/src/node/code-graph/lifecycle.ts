import type { CodeGraphEngine } from '@canopy/code-graph/engine';
import { existsSync } from 'node:fs';
import { getWorktreeCodeGraphDbPath } from './worktree-paths';

export function codeGraphWorktreeKey(
  workspaceId: string,
  worktreeId: string,
): string {
  return `${workspaceId}/${worktreeId}`;
}

export interface CodeGraphWorktreeLifecycle {
  hasGraph(workspaceId: string, worktreeId: string): boolean;
  closeWorktree(workspaceId: string, worktreeId: string): Promise<void>;
  withWorktreeClosed<T>(
    workspaceId: string,
    worktreeId: string,
    operation: () => Promise<T>,
  ): Promise<T>;
  closeAll(): Promise<void>;
}

export class CodeGraphWorktreeGate implements CodeGraphWorktreeLifecycle {
  public readonly engines = new Map<string, Promise<CodeGraphEngine>>();
  public readonly buildQueues = new Map<string, Promise<void>>();
  public readonly closing = new Map<string, Promise<void>>();
  public readonly engineFiles = new WeakMap<CodeGraphEngine, string>();

  public hasGraph(workspaceId: string, worktreeId: string): boolean {
    return existsSync(getWorktreeCodeGraphDbPath(workspaceId, worktreeId));
  }

  public async closeWorktree(
    workspaceId: string,
    worktreeId: string,
  ): Promise<void> {
    await this.closeByKey(codeGraphWorktreeKey(workspaceId, worktreeId));
  }

  public async withWorktreeClosed<T>(
    workspaceId: string,
    worktreeId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.runWhileClosed(
      codeGraphWorktreeKey(workspaceId, worktreeId),
      operation,
    );
  }

  public async closeAll(): Promise<void> {
    const keys = new Set<string>([
      ...Array.from(this.engines.keys()),
      ...Array.from(this.buildQueues.keys()),
      ...Array.from(this.closing.keys()),
    ]);
    const results = await Promise.allSettled(
      Array.from(keys, (key) => this.closeByKey(key)),
    );
    const firstRejection = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (firstRejection !== undefined) {
      throw firstRejection.reason instanceof Error
        ? firstRejection.reason
        : new Error(String(firstRejection.reason));
    }
  }

  private closeByKey(key: string): Promise<void> {
    return this.runWhileClosed(key, () => Promise.resolve());
  }

  private runWhileClosed<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previousClose = this.closing.get(key);
    const closed =
      previousClose === undefined
        ? this.performClose(key)
        : previousClose.then(() => this.performClose(key));
    const run = closed.then(operation);
    const marker = run.then(
      () => undefined,
      () => undefined,
    );
    this.closing.set(key, marker);
    void marker.then(() => {
      if (this.closing.get(key) === marker) {
        this.closing.delete(key);
      }
    });
    return run;
  }

  private async performClose(key: string): Promise<void> {
    const pendingBuild = this.buildQueues.get(key);
    const enginePromise = this.engines.get(key);
    this.buildQueues.delete(key);
    this.engines.delete(key);

    if (pendingBuild !== undefined) {
      await pendingBuild;
    }

    const reopened = this.engines.get(key);
    if (reopened !== undefined) {
      this.engines.delete(key);
    }

    const firstError = await this.closeEngineCollectingError(enginePromise);
    const secondError = await this.closeEngineCollectingError(reopened);
    const failure = firstError ?? secondError;
    if (failure !== undefined) {
      throw failure;
    }
  }

  private async closeEngineCollectingError(
    enginePromise: Promise<CodeGraphEngine> | undefined,
  ): Promise<Error | undefined> {
    if (enginePromise === undefined) {
      return undefined;
    }
    let engine: CodeGraphEngine;
    try {
      engine = await enginePromise;
    } catch {
      return undefined;
    }
    try {
      engine.close();
      return undefined;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }
}

let instance: CodeGraphWorktreeGate | null = null;

export function getCodeGraphWorktreeGate(): CodeGraphWorktreeGate {
  if (instance === null) {
    instance = new CodeGraphWorktreeGate();
  }
  return instance;
}

const lifecycle: CodeGraphWorktreeLifecycle = Object.freeze({
  hasGraph: (workspaceId: string, worktreeId: string): boolean =>
    getCodeGraphWorktreeGate().hasGraph(workspaceId, worktreeId),
  closeWorktree: (workspaceId: string, worktreeId: string): Promise<void> =>
    getCodeGraphWorktreeGate().closeWorktree(workspaceId, worktreeId),
  withWorktreeClosed: <T>(
    workspaceId: string,
    worktreeId: string,
    operation: () => Promise<T>,
  ): Promise<T> =>
    getCodeGraphWorktreeGate().withWorktreeClosed(
      workspaceId,
      worktreeId,
      operation,
    ),
  closeAll: (): Promise<void> => getCodeGraphWorktreeGate().closeAll(),
});

export function getCodeGraphWorktreeLifecycle(): CodeGraphWorktreeLifecycle {
  return lifecycle;
}

async function retireGate(): Promise<void> {
  const current = instance;
  instance = null;
  if (current !== null) {
    await current.closeAll();
  }
}

let retireClaimed = false;

export function claimCodeGraphWorktreeGateRetire(): () => Promise<void> {
  if (retireClaimed) {
    throw new Error('the code-graph gate reset is owned by the service');
  }
  retireClaimed = true;
  return retireGate;
}
