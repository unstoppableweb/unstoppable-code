import type {
  ManagedDelegationLifetimeChangedEvent,
  ManagedDelegationLifetimeStatus,
} from '@canopy/protocol/delegation';
import type { AgentDelegationBroker } from '../broker';

export type DelegationLifetimeScope = ManagedDelegationLifetimeChangedEvent;
export type DelegationLifetimeSnapshot =
  | ReturnType<AgentDelegationBroker['lifetimeSnapshot']>
  | {
      readonly kind: 'error';
      readonly reason: 'invalid_request' | 'scope_unavailable' | 'read_failed';
    };

/**
 * Invalidation-fenced cached lifetime status per worktree, with microtask-
 * coalesced change notifications for `core.managedDelegation.lifetime.events`.
 */
export class DelegationLifetimeTracker {
  private readonly scopes = new Map<string, DelegationLifetimeScope>();
  private readonly cache = new Map<
    string,
    {
      readonly generation: number;
      readonly promise: Promise<ManagedDelegationLifetimeStatus>;
    }
  >();
  private readonly generations = new Map<string, number>();
  private readonly refusals = new Map<string, Set<string>>();
  private readonly observations = new Map<string, string>();
  private readonly dirty = new Map<string, DelegationLifetimeScope>();
  private readonly listeners = new Set<
    (scope: DelegationLifetimeScope) => void
  >();
  private scheduled = false;

  public constructor(
    private readonly read: (
      scope: DelegationLifetimeScope,
    ) => Promise<DelegationLifetimeSnapshot>,
  ) {}

  private key(scope: DelegationLifetimeScope): string {
    return JSON.stringify([scope.projectId, scope.worktreeId]);
  }

  public getLifetimeStatus(
    scope: DelegationLifetimeScope,
  ): Promise<ManagedDelegationLifetimeStatus> {
    const key = this.key(scope);
    this.scopes.set(key, {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    // Limit changes and extensions land in Electron main and nothing here sees
    // them, so a request never joins a read already in flight: it may have
    // been asked after a change. Each request starts a read under a new
    // generation, and a read that a newer one superseded resolves with that
    // newer read's result instead of reading again, so overlapping requests
    // all settle on the freshest snapshot and never restart each other.
    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    const pending = this.readStatus(scope, key, generation);
    this.cache.set(key, { generation, promise: pending });
    void pending.finally(() => {
      if (this.cache.get(key)?.promise === pending) this.cache.delete(key);
    });
    return pending;
  }

  private async readStatus(
    scope: DelegationLifetimeScope,
    key: string,
    generation: number,
  ): Promise<ManagedDelegationLifetimeStatus> {
    await Promise.resolve();
    let snapshot: DelegationLifetimeSnapshot;
    try {
      snapshot = await this.read(scope);
    } catch {
      snapshot = { kind: 'error', reason: 'read_failed' };
    }
    if (this.generations.get(key) !== generation) {
      // Superseded: a newer request's read or a change came after this one.
      const latest = this.cache.get(key);
      if (latest && latest.generation > generation) return latest.promise;
      // A change with no newer read in flight: read once more.
      return this.getLifetimeStatus(scope);
    }
    if (snapshot.kind !== 'available') return snapshot;
    if (!snapshot.atLimit) this.refusals.delete(key);
    return {
      kind: 'available',
      occupied: snapshot.occupied,
      retained: snapshot.retained,
      limit: snapshot.limit,
      cap: snapshot.cap,
      atLimit: snapshot.atLimit,
      canExtend: snapshot.extension === 'possible',
      atCap: snapshot.extension === 'at_cap',
      refusedChatIds: Array.from(this.refusals.get(key) ?? []),
    };
  }

  public refuse(
    scope: DelegationLifetimeScope & { readonly chatId: string },
    reason: 'capacity' | 'policy_unavailable',
  ): void {
    const key = this.key(scope);
    if (reason === 'capacity') {
      const chats = this.refusals.get(key) ?? new Set<string>();
      chats.add(scope.chatId);
      this.refusals.set(key, chats);
    }
    this.changed(scope);
  }

  public observe(
    scope: DelegationLifetimeScope,
    snapshot: DelegationLifetimeSnapshot,
  ): void {
    const key = this.key(scope);
    const value = JSON.stringify(snapshot);
    if (this.observations.get(key) === value) return;
    this.observations.set(key, value);
    if (snapshot.kind === 'available' && !snapshot.atLimit)
      this.refusals.delete(key);
    this.changed(scope);
  }

  public changed(scope: DelegationLifetimeScope): void {
    const key = this.key(scope);
    const target: DelegationLifetimeScope = {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    };
    this.scopes.set(key, target);
    // Supersede every read in flight; with no newer read, each reads again.
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.cache.delete(key);
    this.dirty.set(key, target);
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask((): void => {
      this.scheduled = false;
      const dirty = Array.from(this.dirty.values());
      this.dirty.clear();
      for (const next of dirty) {
        for (const listener of Array.from(this.listeners)) {
          try {
            listener(next);
          } catch {
            // An observer cannot affect admission or other subscribers.
          }
        }
      }
    });
  }

  public changedAll(): void {
    for (const scope of Array.from(this.scopes.values())) this.changed(scope);
  }

  public subscribe(
    listener: (scope: DelegationLifetimeScope) => void,
  ): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }
}
