import type { CodeGraphEngine } from '@canopy/code-graph/engine';
import { existsSync } from 'node:fs';
import { getWorktreeCodeGraphDbPath } from './worktree-paths';

export function codeGraphWorktreeKey(
  workspaceId: string,
  worktreeId: string,
): string {
  return `${workspaceId}/${worktreeId}`;
}

/**
 * What Electron main uses: it checks for and closes worktree graphs but never
 * opens one, so this module only type-imports the engine and main does not
 * bundle it.
 */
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

/**
 * The per-process close gate and all engine-cache state of the code-graph
 * worktree service. `CodeGraphWorktreeService` (service.ts) is the only
 * writer of the maps and keeps no state of its own; see its doc comment for
 * the full ordering contract.
 *
 * Close guarantee: when `closeWorktree`/`closeAll` resolves, every engine the
 * service opened for the key up to that point has been closed — the close
 * evicts both map entries synchronously, drains the old queue tail, and then
 * closes both the originally cached engine and any engine that old-queue work
 * re-cached while draining. An in-flight close is tracked in `closing`.
 */
export class CodeGraphWorktreeGate implements CodeGraphWorktreeLifecycle {
  public readonly engines = new Map<string, Promise<CodeGraphEngine>>();
  public readonly buildQueues = new Map<string, Promise<void>>();
  public readonly closing = new Map<string, Promise<void>>();
  /** The `dev:ino` of the database file each engine opened. */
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

  /**
   * Closes the cached reader and prevents a new one from opening while an
   * external operation replaces the worktree database. The replacement runs
   * under the same close gate used by getEngine/buildOrUpdate, so readers can
   * only reopen after the new database is fully installed.
   */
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
    // allSettled (not Promise.all) so one key's close failure never abandons
    // the others' close work — every engine's fds still get released — then
    // rethrow the first failure so the caller still learns something broke.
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
    // Chain behind any in-flight close for this key so overlapping closes
    // also cover engines opened by builds that were gated on the earlier
    // close. With no in-flight close, performClose is invoked directly so its
    // capture-and-evict prefix runs synchronously within this call.
    const previousClose = this.closing.get(key);
    const closed =
      previousClose === undefined
        ? this.performClose(key)
        : previousClose.then(() => this.performClose(key));
    const run = closed.then(operation);
    // The registered marker must never reject (getEngine/buildOrUpdate await
    // it); the caller still sees performClose failures through `run`.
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
    // Capture, then evict BOTH map entries synchronously before awaiting
    // anything. A buildOrUpdate issued after this point finds no queue and
    // seeds its fresh queue behind `closing`, and public getEngine waits for
    // `closing`, so no new work can adopt an engine this close will shut down.
    const pendingBuild = this.buildQueues.get(key);
    const enginePromise = this.engines.get(key);
    this.buildQueues.delete(key);
    this.engines.delete(key);

    if (pendingBuild !== undefined) {
      // The stored tail never rejects (see buildOrUpdate), so this always
      // resolves once every build already chained for this key settles.
      await pendingBuild;
    }

    // A build already chained on the old queue may have re-opened and
    // re-cached an engine while the tail drained (its body bypasses the
    // close-gate). Work issued mid-close cannot have — it is queued behind
    // this close — so any cache entry present now belongs to old-queue work.
    // Sweep it too: nothing this service opened for the key survives.
    const reopened = this.engines.get(key);
    if (reopened !== undefined) {
      this.engines.delete(key);
    }

    // Close BOTH captured engines even if the first close throws — otherwise a
    // throwing `enginePromise` close would leak the reopened engine's open fds.
    // Collect any errors, then rethrow the first so the failure still surfaces.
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
      // The open itself failed; there is nothing open to close.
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

/**
 * Service-only (the code-graph read boundary guards it): the process's one
 * gate with its engine cache.
 */
export function getCodeGraphWorktreeGate(): CodeGraphWorktreeGate {
  if (instance === null) {
    instance = new CodeGraphWorktreeGate();
  }
  return instance;
}

// Main gets these four calls and nothing else: no handle on the gate's maps.
// Each call resolves the current gate, as calling the getter per use did.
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

/** The process's one code-graph close gate, shared with the full service. */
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

/**
 * Hands the gate's test reset (close every engine the gate holds, then drop
 * it so the next caller gets a fresh one) to its one owner: service.ts claims
 * it at load, and its service reset drops the cached service before calling
 * it, so no service is left bound to a retired gate. A second claim throws.
 */
export function claimCodeGraphWorktreeGateRetire(): () => Promise<void> {
  if (retireClaimed) {
    throw new Error('the code-graph gate reset is owned by the service');
  }
  retireClaimed = true;
  return retireGate;
}
