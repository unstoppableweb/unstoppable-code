import type {
  ChatGetStateRequest,
  ChatStateChangedEvent,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';

export type ChatScopeSyncPhase =
  | 'hydrating'
  | 'live'
  | 'refreshing'
  | 'refresh_error';

export interface ChatScopeSyncStatus {
  phase: ChatScopeSyncPhase;
  revision: number | null;
  reason?: string;
}

export type ChatScopeHydrateResult = 'installed' | 'already' | 'failed';

export interface RevisionedChatSyncPort {
  getState(request: ChatGetStateRequest): Promise<ChatStateSnapshot>;
}

export interface RevisionedChatSyncHost {
  installSnapshot(
    snapshot: ChatStateSnapshot,
    context: { reason: 'hydrate' | 'refresh' },
  ): void;
  applyCommittedEvent(event: ChatStateChangedEvent): void;
  onStatusChanged?(
    projectId: string,
    worktreeId: string,
    status: ChatScopeSyncStatus | null,
  ): void;
  onTrackedScopesChanged?(scopes: ChatGetStateRequest[]): void;
  canInstall?(projectId: string): boolean;
}

const MAX_BUFFERED_EVENTS = 1000;
const MAX_SEEN_EVENT_IDS = 1000;

interface ScopeState {
  projectId: string;
  worktreeId: string;
  phase: ChatScopeSyncPhase;
  revision: number | null;
  buffered: ChatStateChangedEvent[];
  seenEventIds: Set<string>;
  epoch: number;
  queryInFlight: boolean;
  held?: boolean;
}

function rememberEventId(scope: ScopeState, eventId: string): void {
  scope.seenEventIds.delete(eventId);
  scope.seenEventIds.add(eventId);
  while (scope.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
    const oldest = scope.seenEventIds.values().next().value;
    if (oldest === undefined) break;
    scope.seenEventIds.delete(oldest);
  }
}

export function chatScopeKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

export class RevisionedChatSync {
  private readonly scopes = new Map<string, ScopeState>();
  private epochCounter = 0;

  constructor(
    private readonly port: RevisionedChatSyncPort,
    private readonly host: RevisionedChatSyncHost,
  ) {}

  getStatus(projectId: string, worktreeId: string): ChatScopeSyncStatus | null {
    const scope = this.scopes.get(chatScopeKey(projectId, worktreeId));
    return scope ? { phase: scope.phase, revision: scope.revision } : null;
  }

  isTracking(projectId: string, worktreeId: string): boolean {
    return this.scopes.has(chatScopeKey(projectId, worktreeId));
  }

  handleEvent(event: ChatStateChangedEvent): void {
    const scope = this.scopes.get(
      chatScopeKey(event.projectId, event.worktreeId),
    );
    if (!scope) {
      return;
    }
    if (scope.seenEventIds.has(event.eventId)) {
      return;
    }

    switch (scope.phase) {
      case 'hydrating':
      case 'refreshing':
        this.buffer(scope, event);
        return;
      case 'refresh_error':
        return;
      case 'live':
        if (this.host.canInstall?.(scope.projectId) === false) {
          this.buffer(scope, event);
          scope.phase = 'refreshing';
          scope.held = true;
          this.notify(scope);
          return;
        }
        this.applyLive(scope, event);
        return;
    }
  }

  async hydrate(
    projectId: string,
    worktreeId: string,
    options?: { readonly stillCurrent?: () => boolean },
  ): Promise<ChatScopeHydrateResult> {
    const key = chatScopeKey(projectId, worktreeId);
    const existing = this.scopes.get(key);
    if (existing) {
      return 'already';
    }

    const scope: ScopeState = {
      projectId,
      worktreeId,
      phase: 'hydrating',
      revision: null,
      buffered: [],
      seenEventIds: new Set(),
      epoch: ++this.epochCounter,
      queryInFlight: true,
    };
    this.scopes.set(key, scope);
    this.notifyTrackedScopes();
    this.notify(scope);

    const epoch = scope.epoch;
    try {
      const snapshot = await this.port.getState({ projectId, worktreeId });
      const current = this.scopes.get(key);
      if (!current || current.epoch !== epoch) {
        return 'failed';
      }
      if (
        options?.stillCurrent?.() === false ||
        this.host.canInstall?.(projectId) === false
      ) {
        this.scopes.delete(key);
        this.notifyTrackedScopes();
        this.host.onStatusChanged?.(projectId, worktreeId, null);
        return 'failed';
      }
      current.queryInFlight = false;
      this.install(current, snapshot, 'hydrate');
      return 'installed';
    } catch (error) {
      const current = this.scopes.get(key);
      if (current && current.epoch === epoch) {
        this.scopes.delete(key);
        this.notifyTrackedScopes();
        this.host.onStatusChanged?.(projectId, worktreeId, null);
      }
      throw error;
    }
  }

  adoptSnapshot(snapshot: ChatStateSnapshot): void {
    const key = chatScopeKey(snapshot.projectId, snapshot.worktreeId);
    const scope: ScopeState = {
      projectId: snapshot.projectId,
      worktreeId: snapshot.worktreeId,
      phase: 'live',
      revision: snapshot.revision,
      buffered: [],
      seenEventIds: new Set(),
      epoch: ++this.epochCounter,
      queryInFlight: false,
    };
    this.scopes.set(key, scope);
    this.notifyTrackedScopes();
    this.notify(scope);
  }

  forceRefresh(projectId: string, worktreeId: string): void {
    const scope = this.scopes.get(chatScopeKey(projectId, worktreeId));
    if (!scope || scope.phase !== 'live' || scope.queryInFlight) return;
    scope.phase = 'refreshing';
    this.notify(scope);
    this.refresh(scope);
  }

  retry(projectId: string, worktreeId: string): void {
    const scope = this.scopes.get(chatScopeKey(projectId, worktreeId));
    if (!scope || scope.phase !== 'refresh_error' || scope.queryInFlight) {
      return;
    }
    scope.phase = 'refreshing';
    this.notify(scope);
    this.refresh(scope);
  }

  reconnectRefresh(projectId: string, worktreeId: string): void {
    const scope = this.scopes.get(chatScopeKey(projectId, worktreeId));
    if (!scope || scope.phase === 'hydrating') return;
    scope.epoch = ++this.epochCounter;
    scope.queryInFlight = false;
    scope.buffered = [];
    scope.phase = 'refreshing';
    this.notify(scope);
    this.refresh(scope);
  }

  resumeHeld(): void {
    for (const scope of this.scopes.values()) {
      if (scope.held !== true) continue;
      if (this.host.canInstall?.(scope.projectId) === false) continue;
      scope.held = false;
      this.refresh(scope);
    }
  }

  release(projectId: string, worktreeId: string): void {
    const key = chatScopeKey(projectId, worktreeId);
    const scope = this.scopes.get(key);
    if (!scope) return;
    this.scopes.delete(key);
    this.notifyTrackedScopes();
    this.host.onStatusChanged?.(projectId, worktreeId, null);
  }

  releaseAll(): void {
    const released = Array.from(this.scopes.values());
    if (released.length === 0) return;
    this.scopes.clear();
    this.notifyTrackedScopes();
    for (const scope of released) {
      this.host.onStatusChanged?.(scope.projectId, scope.worktreeId, null);
    }
  }

  private trackedScopes(): ChatGetStateRequest[] {
    return Array.from(this.scopes.values(), (scope) => ({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    }));
  }

  private buffer(scope: ScopeState, event: ChatStateChangedEvent): void {
    rememberEventId(scope, event.eventId);
    scope.buffered.push(event);
    if (scope.buffered.length > MAX_BUFFERED_EVENTS) {
      scope.buffered.shift();
    }
  }

  private applyLive(scope: ScopeState, event: ChatStateChangedEvent): void {
    const applied = scope.revision ?? -1;
    if (event.revision <= applied) {
      return;
    }
    if (event.baseRevision === applied) {
      rememberEventId(scope, event.eventId);
      this.host.applyCommittedEvent(event);
      scope.revision = event.revision;
      this.notify(scope);
      return;
    }
    this.buffer(scope, event);
    scope.phase = 'refreshing';
    this.notify(scope);
    this.refresh(scope);
  }

  private refresh(scope: ScopeState): void {
    if (scope.queryInFlight) return;
    scope.queryInFlight = true;
    const epoch = scope.epoch;
    const key = chatScopeKey(scope.projectId, scope.worktreeId);
    void this.port
      .getState({ projectId: scope.projectId, worktreeId: scope.worktreeId })
      .then((snapshot) => {
        const current = this.scopes.get(key);
        if (!current || current.epoch !== epoch) return;
        current.queryInFlight = false;
        this.install(current, snapshot, 'refresh');
      })
      .catch(() => {
        const current = this.scopes.get(key);
        if (!current || current.epoch !== epoch) return;
        current.queryInFlight = false;
        current.phase = 'refresh_error';
        current.buffered = [];
        this.notify(current);
      });
  }

  private install(
    scope: ScopeState,
    snapshot: ChatStateSnapshot,
    reason: 'hydrate' | 'refresh',
  ): void {
    if (this.host.canInstall?.(scope.projectId) === false) {
      scope.phase = 'refreshing';
      scope.held = true;
      this.notify(scope);
      return;
    }
    const held = scope.revision ?? -1;
    this.host.installSnapshot(snapshot, { reason });
    scope.revision = snapshot.revision;
    scope.phase = 'live';

    const buffered = scope.buffered
      .slice()
      .sort((a, b) => a.revision - b.revision);
    scope.buffered = [];
    scope.seenEventIds.clear();
    const covered = buffered.filter(
      (event) => event.revision > held && event.revision <= snapshot.revision,
    );
    const lastCovered = covered[covered.length - 1];
    const coveredCards = covered.flatMap((event) =>
      event.changes.filter(
        (change) => change.type === 'delegation.card_state_updated',
      ),
    );
    if (lastCovered && coveredCards.length > 0)
      this.host.applyCommittedEvent({ ...lastCovered, changes: coveredCards });
    let gapped = false;
    for (const event of buffered) {
      rememberEventId(scope, event.eventId);
      const applied = scope.revision ?? -1;
      if (event.revision <= applied) continue;
      if (event.baseRevision === applied) {
        this.host.applyCommittedEvent(event);
        scope.revision = event.revision;
        continue;
      }
      gapped = true;
      break;
    }
    if (gapped) {
      scope.phase = 'refreshing';
      this.notify(scope);
      this.refresh(scope);
      return;
    }
    this.notify(scope);
  }

  private notifyTrackedScopes(): void {
    this.host.onTrackedScopesChanged?.(this.trackedScopes());
  }

  private notify(scope: ScopeState): void {
    this.host.onStatusChanged?.(scope.projectId, scope.worktreeId, {
      phase: scope.phase,
      revision: scope.revision,
    });
  }
}
