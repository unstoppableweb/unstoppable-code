import type {
  ChatGetStateRequest,
  ChatInterestDeclaration,
  ChatRuntimeState,
  ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import {
  isStreamedChatStateEvent,
  mergeChatStateChangedEvents,
} from '@canopy/desktop-shared/lib/chat-state-cadence';

const CHAT_STATE_PUBLICATION_TICK_MS = 16;
const MAX_CHAT_STATE_EVENTS_PER_MESSAGE = 64;
const MAX_TRACKED_RUNTIMES = 10_000;
const MAX_SNAPSHOT_BOUNDARIES = 16;

function scopeKey(projectId: string, worktreeId: string): string {
  return JSON.stringify([projectId, worktreeId]);
}

type ChatStateScopeDeclaration = 'all' | readonly ChatGetStateRequest[];

const declaredScopes = new WeakMap<
  object,
  ReadonlyMap<string, ChatGetStateRequest>
>();

export function declaredChatScopesOf(
  subscriber: object,
): ReadonlyMap<string, ChatGetStateRequest> {
  return declaredScopes.get(subscriber) ?? new Map();
}

export function rendererWantsScope(
  subscriber: object,
  projectId: string,
  worktreeId: string,
): boolean {
  const scopes = declaredScopes.get(subscriber);
  return scopes === undefined || scopes.has(scopeKey(projectId, worktreeId));
}

export class ChatStateSubscriptions<Subscriber extends object> {
  private readonly interests = new Map<Subscriber, ChatInterestDeclaration>();

  declare(
    subscriber: Subscriber,
    declaration: ChatStateScopeDeclaration,
  ): void {
    if (declaration === 'all') {
      declaredScopes.delete(subscriber);
      return;
    }
    declaredScopes.set(
      subscriber,
      new Map(
        declaration.map((scope) => [
          scopeKey(scope.projectId, scope.worktreeId),
          scope,
        ]),
      ),
    );
  }

  resetScopes(subscriber: Subscriber): void {
    declaredScopes.delete(subscriber);
  }

  reset(subscriber: Subscriber): void {
    this.resetScopes(subscriber);
    this.resetInterest(subscriber);
  }

  declareInterest(
    subscriber: Subscriber,
    interest: ChatInterestDeclaration,
  ): void {
    this.interests.set(subscriber, interest);
  }

  resetInterest(subscriber: Subscriber): void {
    this.interests.delete(subscriber);
  }

  interestOf(subscriber: Subscriber): ChatInterestDeclaration | undefined {
    return this.interests.get(subscriber);
  }

  interestEntries(): Array<[Subscriber, ChatInterestDeclaration]> {
    return Array.from(this.interests.entries());
  }

  wants(
    subscriber: Subscriber,
    projectId: string,
    worktreeId: string,
  ): boolean {
    return rendererWantsScope(subscriber, projectId, worktreeId);
  }
}

interface ChatStateDeliveryOptions<Target extends object> {
  deliver(target: Target, event: ChatStateChangedEvent): void;
  transform?(
    target: Target,
    event: ChatStateChangedEvent,
  ): ChatStateChangedEvent | null;
  setTimer(callback: () => void, delayMs: number): () => void;
  now(): number;
  tickMs?: number;
  maxEventsPerMessage?: number;
}

interface PendingRun {
  events: [ChatStateChangedEvent, ...ChatStateChangedEvent[]];
  due: number;
}

interface TargetState<Target extends object> {
  target: Target;
  runs: Map<string, PendingRun>;
  lastSentAt: Map<string, number>;
  snapshotsInFlight: Map<string, number>;
  snapshotBoundaries: Map<string, Set<number>>;
}

export class ChatStateDelivery<Target extends object> {
  private readonly targets = new Map<Target, TargetState<Target>>();
  private readonly runtimes = new Map<string, ChatRuntimeState>();
  private readonly tickMs: number;
  private readonly maxEventsPerMessage: number;
  private cancelTimer: (() => void) | null = null;
  private timerDue = Number.POSITIVE_INFINITY;
  private disposed = false;
  private readonly delivering = new Set<object>();

  constructor(private readonly options: ChatStateDeliveryOptions<Target>) {
    this.tickMs = options.tickMs ?? CHAT_STATE_PUBLICATION_TICK_MS;
    this.maxEventsPerMessage = Math.max(
      1,
      options.maxEventsPerMessage ?? MAX_CHAT_STATE_EVENTS_PER_MESSAGE,
    );
  }

  publish(event: ChatStateChangedEvent, targets: readonly Target[]): void {
    const scope = scopeKey(event.projectId, event.worktreeId);
    const streamed =
      !this.disposed &&
      isStreamedChatStateEvent(event, (chatId) =>
        this.runtimes.get(`${scope}${JSON.stringify(chatId)}`),
      );
    this.track(scope, event);
    for (const target of targets) {
      const projected = this.options.transform
        ? this.options.transform(target, event)
        : event;
      if (projected === null) {
        this.flushTarget(target);
        continue;
      }
      if (!streamed) {
        this.flushTarget(target);
        this.deliver(this.stateFor(target), scope, projected);
        continue;
      }
      this.enqueue(this.stateFor(target), scope, projected);
    }
    for (const target of targets) {
      this.passBoundaries(this.stateFor(target), scope, event.revision);
    }
  }

  beginSnapshot(
    target: Target,
    projectId: string,
    worktreeId: string,
  ): (revision: number | undefined) => void {
    const scope = scopeKey(projectId, worktreeId);
    const state = this.stateFor(target);
    state.snapshotsInFlight.set(
      scope,
      (state.snapshotsInFlight.get(scope) ?? 0) + 1,
    );
    let ended = false;
    return (revision): void => {
      if (ended) return;
      ended = true;
      const count = (state.snapshotsInFlight.get(scope) ?? 1) - 1;
      if (count > 0) state.snapshotsInFlight.set(scope, count);
      else state.snapshotsInFlight.delete(scope);
      if (revision === undefined) return;
      let boundaries = state.snapshotBoundaries.get(scope);
      if (!boundaries) {
        boundaries = new Set();
        state.snapshotBoundaries.set(scope, boundaries);
      }
      boundaries.add(revision);
      if (boundaries.size > MAX_SNAPSHOT_BOUNDARIES) {
        boundaries.delete(Math.min(...Array.from(boundaries)));
      }
    };
  }

  flushTarget(target: object): void {
    if (this.delivering.has(target)) return;
    const state = this.findState(target);
    if (!state || state.runs.size === 0) return;
    const runs = Array.from(state.runs.entries());
    state.runs.clear();
    for (const [scope, run] of runs) {
      this.deliver(state, scope, mergeChatStateChangedEvents(run.events));
    }
    this.rearm();
  }

  flushAll(): void {
    for (const state of Array.from(this.targets.values())) {
      this.flushTarget(state.target);
    }
  }

  forgetTarget(target: object): void {
    const state = this.findState(target);
    if (!state) return;
    this.targets.delete(state.target);
    this.rearm();
  }

  resetClassification(): void {
    this.runtimes.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.flushAll();
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.timerDue = Number.POSITIVE_INFINITY;
  }

  private findState(target: object): TargetState<Target> | undefined {
    if (this.targets.size === 0) return undefined;
    return Array.from(this.targets.values()).find(
      (state) => state.target === target,
    );
  }

  private stateFor(target: Target): TargetState<Target> {
    let state = this.targets.get(target);
    if (!state) {
      state = {
        target,
        runs: new Map(),
        lastSentAt: new Map(),
        snapshotsInFlight: new Map(),
        snapshotBoundaries: new Map(),
      };
      this.targets.set(target, state);
    }
    return state;
  }

  private track(scope: string, event: ChatStateChangedEvent): void {
    for (const change of event.changes) {
      if (change.type === 'runtime.patched') {
        if (this.runtimes.size >= MAX_TRACKED_RUNTIMES) this.runtimes.clear();
        this.runtimes.set(
          `${scope}${JSON.stringify(change.chatId)}`,
          change.runtime,
        );
      } else if (change.type === 'tab.removed') {
        this.runtimes.delete(`${scope}${JSON.stringify(change.tabId)}`);
      }
    }
  }

  private enqueue(
    state: TargetState<Target>,
    scope: string,
    event: ChatStateChangedEvent,
  ): void {
    const run = state.runs.get(scope);
    if (run) {
      const last = run.events[run.events.length - 1] ?? run.events[0];
      if (
        event.baseRevision === last.revision &&
        run.events.length < this.maxEventsPerMessage &&
        !state.snapshotsInFlight.has(scope) &&
        state.snapshotBoundaries.get(scope)?.has(event.baseRevision) !== true
      ) {
        run.events.push(event);
        return;
      }
      state.runs.delete(scope);
      this.deliver(state, scope, mergeChatStateChangedEvents(run.events));
    }
    const lastSentAt = state.lastSentAt.get(scope);
    if (
      lastSentAt === undefined ||
      this.options.now() - lastSentAt >= this.tickMs
    ) {
      this.deliver(state, scope, event);
      return;
    }
    state.runs.set(scope, { events: [event], due: lastSentAt + this.tickMs });
    this.rearm();
  }

  private passBoundaries(
    state: TargetState<Target>,
    scope: string,
    revision: number,
  ): void {
    const boundaries = state.snapshotBoundaries.get(scope);
    if (!boundaries) return;
    boundaries.forEach((boundary) => {
      if (boundary < revision) boundaries.delete(boundary);
    });
    if (boundaries.size === 0) state.snapshotBoundaries.delete(scope);
  }

  private deliver(
    state: TargetState<Target>,
    scope: string,
    event: ChatStateChangedEvent,
  ): void {
    state.lastSentAt.set(scope, this.options.now());
    this.delivering.add(state.target);
    try {
      this.options.deliver(state.target, event);
    } finally {
      this.delivering.delete(state.target);
    }
  }

  private rearm(): void {
    let due = Number.POSITIVE_INFINITY;
    this.targets.forEach((state) => {
      state.runs.forEach((run) => {
        due = Math.min(due, run.due);
      });
    });
    if (due === this.timerDue) return;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.timerDue = due;
    if (due === Number.POSITIVE_INFINITY) return;
    this.cancelTimer = this.options.setTimer(
      () => {
        this.cancelTimer = null;
        this.timerDue = Number.POSITIVE_INFINITY;
        this.flushDue();
      },
      Math.max(0, due - this.options.now()),
    );
  }

  private flushDue(): void {
    const now = this.options.now();
    for (const state of Array.from(this.targets.values())) {
      for (const [scope, run] of Array.from(state.runs.entries())) {
        if (run.due > now || state.runs.get(scope) !== run) continue;
        state.runs.delete(scope);
        this.deliver(state, scope, mergeChatStateChangedEvents(run.events));
      }
    }
    this.rearm();
  }
}
