import { GitHubBrokerError } from './github-broker';
import { withJitter } from '@canopy/core-runtime/node/github/broker/rate-limit';
import { logMainProcessWarn } from './main-process-logging';

interface GitHubResourceSubscription {
  watcherId: string;
  delivering?: boolean;
}

interface GitHubResourceObservation {
  kind: 'snapshot' | 'source_failure' | 'rate_limited';
  subscriberIds?: readonly string[];
}

export interface GitHubObservedResource<
  TSubscription extends GitHubResourceSubscription,
> {
  key: string;
  subscribers: Map<string, TSubscription>;
  dueAt: number;
  errorCount: number;
  controller?: AbortController;
  inFlight: boolean;
  rateLimitedUntil?: number;
}

export class GitHubWatcherStoreUnreadableError extends Error {
  declare readonly cause?: unknown;

  constructor(cause: unknown) {
    super('The GitHub watcher store could not be read.');
    this.name = 'GitHubWatcherStoreUnreadableError';
    this.cause = cause;
  }
}

interface GitHubResourceObserverCallbacks<TSubscription, TObservation> {
  listSubscriptions(): Promise<TSubscription[]>;
  applyObservation(observation: {
    observations: TObservation[];
  }): Promise<ReadonlySet<string>>;
}

export interface GitHubResourceAdapter<
  TSubscription extends GitHubResourceSubscription,
  TResource extends GitHubObservedResource<TSubscription>,
  TObservation extends GitHubResourceObservation,
> {
  resourceKey(subscription: TSubscription): string;
  createResource(
    key: string,
    subscriptions: TSubscription[],
    subscribers: Map<string, TSubscription>,
    now: number,
  ): TResource;
  refreshResource?(resource: TResource, subscriptions: TSubscription[]): void;
  observe(
    resource: TResource,
    signal: AbortSignal,
    isCurrent: () => boolean,
    known: (observations: TObservation[]) => void,
  ): Promise<TObservation[]>;
  settles(observation: TObservation): boolean;
  dueByTime?(observation: TObservation): number;
  sourceFailure(resource: TResource): TObservation[];
  rateLimited?(
    resource: TResource,
    retryAt: number,
    subscriberIds?: string[],
  ): TObservation[];
}

const TRANSIENT_DELAYS_MS = [10_000, 20_000, 40_000, 60_000];
const RESCAN_RETRY_DELAY_MS = 10_000;
const RATE_LIMIT_RESUME_SLACK_MS = 2_000;
const MAX_EQUAL_READS = 100;

export function githubResourceBackoffDelayMs(errorCount: number): number {
  return TRANSIENT_DELAYS_MS[
    Math.min(
      Math.max(0, Math.floor(errorCount)),
      TRANSIENT_DELAYS_MS.length - 1,
    )
  ];
}

export function githubResourceNextDelayMs(
  computedDelayMs: number,
  pollIntervalMs?: number,
): number {
  return Math.max(withJitter(computedDelayMs), pollIntervalMs ?? 0);
}

export function githubRateLimitRetryAt(error: unknown): number | undefined {
  return error instanceof GitHubBrokerError &&
    error.code === 'rate_limited' &&
    error.retryAt !== undefined
    ? error.retryAt
    : undefined;
}

export function isPermanentGitHubSourceFailure(error: unknown): boolean {
  return (
    error instanceof GitHubBrokerError &&
    (error.code === 'permission_denied' ||
      error.code === 'not_found' ||
      error.code === 'invalid_response')
  );
}

type CycleReads<TObservation> = Map<string, TObservation[]>;

interface EqualReads {
  content: string;
  count: number;
}

interface HeldReads<TObservation> {
  cycles: CycleReads<TObservation>[];
  equalReads: Map<string, EqualReads>;
  refusals: number;
  retryAt: number;
}

function countEqualReads<TObservation>(
  { equalReads }: HeldReads<TObservation>,
  key: string,
  observations: readonly TObservation[],
  dueByTime: readonly number[],
): number {
  const content = JSON.stringify(
    [observations, dueByTime],
    (name, value: unknown) => (name === 'observedAt' ? undefined : value),
  );
  const newest = equalReads.get(key);
  const count = newest?.content === content ? newest.count + 1 : 1;
  equalReads.set(key, { content, count });
  return count;
}

function readFor<TObservation extends GitHubResourceObservation>(
  watcherIds: readonly string[],
  observations: readonly TObservation[],
): TObservation[] {
  return observations.flatMap((observation) => {
    const subscriberIds = watcherIds.filter(
      (id) => observation.subscriberIds?.includes(id) ?? true,
    );
    return subscriberIds.length > 0 ? [{ ...observation, subscriberIds }] : [];
  });
}

export class GitHubResourceObserver<
  TSubscription extends GitHubResourceSubscription,
  TResource extends GitHubObservedResource<TSubscription>,
  TObservation extends GitHubResourceObservation,
> {
  private callbacks: GitHubResourceObserverCallbacks<
    TSubscription,
    TObservation
  > | null = null;
  private resources = new Map<string, TResource>();
  private held = new Map<string, HeldReads<TObservation>>();
  private reading: CycleReads<TObservation> = new Map<string, TObservation[]>();
  private failedSubscriberIds = new WeakMap<TResource, ReadonlySet<string>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private cycleActive = false;
  private rescanGeneration = 0;
  private rescanRetryAt = Number.POSITIVE_INFINITY;

  constructor(
    private readonly adapter: GitHubResourceAdapter<
      TSubscription,
      TResource,
      TObservation
    >,
  ) {}

  configure(
    callbacks: GitHubResourceObserverCallbacks<TSubscription, TObservation>,
  ): void {
    this.callbacks = callbacks;
    this.start();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.rescan();
  }

  async rescan(): Promise<void> {
    if (!this.running || !this.callbacks) return;
    const generation = ++this.rescanGeneration;
    let subscriptions: TSubscription[];
    try {
      subscriptions = await this.callbacks.listSubscriptions();
    } catch {
      if (generation !== this.rescanGeneration || !this.running) return;
      this.rescanRetryAt = Date.now() + RESCAN_RETRY_DELAY_MS;
      this.scheduleNextCycle();
      return;
    }
    if (generation !== this.rescanGeneration || !this.running) return;
    this.rescanRetryAt = Number.POSITIVE_INFINITY;

    const nextSubscribers = new Map<string, TSubscription[]>();
    for (const subscription of subscriptions) {
      const key = this.adapter.resourceKey(subscription);
      const entries = nextSubscribers.get(key) ?? [];
      entries.push(subscription);
      nextSubscribers.set(key, entries);
    }

    for (const [key, resource] of Array.from(this.resources.entries())) {
      if (nextSubscribers.has(key)) continue;
      resource.controller?.abort();
      this.resources.delete(key);
    }

    const now = Date.now();
    const pausedJoins = new Map<string, TObservation[]>();
    for (const [key, entries] of Array.from(nextSubscribers.entries())) {
      const subscribers = new Map(
        entries.map((entry) => [entry.watcherId, entry]),
      );
      const ready = entries.filter(({ delivering }) => !delivering);
      const readers = ready.length > 0 ? ready : entries;
      const existing = this.resources.get(key);
      if (existing && !this.joinedAfterPermanentFailure(existing, entries)) {
        const joined = Array.from(subscribers.keys()).filter(
          (watcherId) => !existing.subscribers.has(watcherId),
        );
        existing.subscribers = subscribers;
        this.adapter.refreshResource?.(existing, readers);
        if (
          joined.length > 0 &&
          existing.rateLimitedUntil !== undefined &&
          existing.rateLimitedUntil > now
        ) {
          pausedJoins.set(
            key,
            readFor(
              joined,
              this.adapter.rateLimited?.(
                existing,
                existing.rateLimitedUntil,
                joined,
              ) ?? [],
            ),
          );
        }
        continue;
      }
      this.resources.set(
        key,
        this.adapter.createResource(key, readers, subscribers, now),
      );
    }
    await this.report(pausedJoins);
    this.scheduleNextCycle();
  }

  private joinedAfterPermanentFailure(
    resource: TResource,
    entries: TSubscription[],
  ): boolean {
    if (resource.inFlight || Number.isFinite(resource.dueAt)) return false;
    const failed = this.failedSubscriberIds.get(resource);
    return entries.some((entry) => !failed?.has(entry.watcherId));
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.rescanGeneration += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const resource of Array.from(this.resources.values())) {
      resource.controller?.abort();
    }
    this.resources.clear();
    this.held.clear();
    this.rescanRetryAt = Number.POSITIVE_INFINITY;
  }

  notTaken(watcherId: string): Array<[string, TObservation]> {
    const held = this.held.get(watcherId)?.cycles ?? [];
    const running = this.cycleFor(watcherId, this.reading);
    for (const key of Array.from(running.keys())) {
      if (
        held.some((cycle) =>
          cycle.get(key)?.some((entry) => this.adapter.settles(entry)),
        )
      )
        running.delete(key);
    }
    return [...held, running].flatMap((cycle) =>
      Array.from(cycle).flatMap(([key, observations]) =>
        observations.map((entry): [string, TObservation] => [key, entry]),
      ),
    );
  }

  endsNotTaken(watcherId: string): TObservation[] {
    return this.notTaken(watcherId)
      .map(([, entry]) => entry)
      .filter(
        (entry) =>
          entry.kind === 'source_failure' || this.adapter.settles(entry),
      );
  }

  private scheduleNextCycle(): void {
    if (!this.running || this.cycleActive) return;
    const dueAt = this.listingRefused()
      ? this.rescanRetryAt
      : Math.min(
          ...Array.from(this.held.values(), ({ retryAt }) => retryAt),
          ...this.readableResources().map((resource) => resource.dueAt),
        );
    if (Number.isFinite(dueAt)) this.armTimer(dueAt);
    else if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private listingRefused(): boolean {
    return Number.isFinite(this.rescanRetryAt);
  }

  private readableResources(): TResource[] {
    return Array.from(this.resources.values()).filter(
      (resource) =>
        !resource.inFlight &&
        Array.from(resource.subscribers).some(
          ([id, { delivering }]) => !delivering && !this.held.has(id),
        ),
    );
  }

  private isListed(watcherId: string): boolean {
    return Array.from(this.resources.values()).some(({ subscribers }) =>
      subscribers.has(watcherId),
    );
  }

  private armTimer(timestampMs: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.runCycle();
      },
      Math.max(0, timestampMs - Date.now()),
    );
    this.timer.unref?.();
  }

  private async runCycle(): Promise<void> {
    if (!this.running || this.cycleActive || !this.callbacks) return;
    this.cycleActive = true;
    let listAgain = true;
    try {
      if (this.listingRefused()) return;
      const now = Date.now();
      const due = this.readableResources().filter(
        (resource) => resource.dueAt <= now,
      );
      due.sort((left, right) => left.dueAt - right.dueAt);
      const held = Array.from(this.held.entries());
      const retryAt = Math.min(...held.map(([, entry]) => entry.retryAt));
      const readAt = Math.min(...due.map((resource) => resource.dueAt));
      const overdue = held.find(([, entry]) => entry.retryAt === retryAt);
      if (overdue && retryAt <= now && retryAt <= readAt) {
        const [watcherId, { cycles }] = overdue;
        await this.apply([watcherId], cycles[0]);
        listAgain = !this.held.has(watcherId);
        return;
      }
      const observed = new Map<string, TObservation[]>();
      this.reading = observed;

      await Promise.all(
        due.map(async (resource) => {
          const observations: TObservation[] = [];
          resource.inFlight = true;
          const controller = new AbortController();
          resource.controller = controller;
          const isCurrent = (): boolean =>
            this.running &&
            this.resources.get(resource.key) === resource &&
            resource.subscribers.size > 0;
          const known = (entries: TObservation[]): void => {
            observed.set(
              resource.key,
              readFor(Array.from(resource.subscribers.keys()), entries),
            );
          };
          try {
            const read = await this.adapter.observe(
              resource,
              controller.signal,
              isCurrent,
              known,
            );
            observations.push(...read);
            resource.rateLimitedUntil = undefined;
          } catch (error) {
            if (
              !this.running ||
              this.resources.get(resource.key) !== resource ||
              controller.signal.aborted
            ) {
              return;
            }
            const retryAt = githubRateLimitRetryAt(error);
            if (isPermanentGitHubSourceFailure(error)) {
              observations.push(...this.adapter.sourceFailure(resource));
              this.failedSubscriberIds.set(
                resource,
                new Set(resource.subscribers.keys()),
              );
              resource.dueAt = Number.POSITIVE_INFINITY;
            } else if (retryAt !== undefined && retryAt > Date.now()) {
              resource.dueAt = retryAt + withJitter(RATE_LIMIT_RESUME_SLACK_MS);
              if (resource.rateLimitedUntil !== retryAt) {
                resource.rateLimitedUntil = retryAt;
                observations.push(
                  ...(this.adapter.rateLimited?.(resource, retryAt) ?? []),
                );
              }
            } else {
              const delay = githubResourceBackoffDelayMs(resource.errorCount);
              resource.errorCount += 1;
              resource.dueAt = Date.now() + withJitter(delay);
            }
          } finally {
            resource.inFlight = false;
            resource.controller = undefined;
            known(observations);
          }
        }),
      );

      await this.report(observed);
    } finally {
      this.cycleActive = false;
      this.reading = new Map<string, TObservation[]>();
      if (this.running) {
        if (listAgain) await this.rescan();
        this.scheduleNextCycle();
      }
    }
  }

  private cycleFor(
    watcherId: string,
    cycle: CycleReads<TObservation>,
  ): Map<string, TObservation[]> {
    return new Map(
      Array.from(cycle)
        .map(([key, observations]): [string, TObservation[]] => [
          key,
          readFor([watcherId], observations),
        ])
        .filter(([, observations]) => observations.length > 0),
    );
  }

  private holdBehind(
    hold: HeldReads<TObservation>,
    watcherId: string,
    cycle: CycleReads<TObservation>,
  ): void {
    const failed = ({ kind }: TObservation): boolean =>
      kind === 'source_failure';
    const paused = ({ kind }: TObservation): boolean => kind === 'rate_limited';
    const settles = (observation: TObservation): boolean =>
      this.adapter.settles(observation);
    if (
      hold.cycles.some((held) => Array.from(held.values()).flat().some(failed))
    )
      return;
    const reads = this.cycleFor(watcherId, cycle);
    for (const [key, observations] of Array.from(reads)) {
      const holders = hold.cycles.filter((held) => held.has(key));
      const [last] = holders.slice(-1);
      const previous = last?.get(key) ?? [];
      if (previous.some(settles)) reads.delete(key);
      else if (observations.some(paused)) {
        if (previous.some(paused) && last !== hold.cycles[0]) last.delete(key);
        hold.equalReads.clear();
      } else if (
        !observations.some((entry) => failed(entry) || settles(entry)) &&
        countEqualReads(
          hold,
          key,
          observations,
          observations.map((entry) => this.adapter.dueByTime?.(entry) ?? 0),
        ) > MAX_EQUAL_READS
      )
        reads.delete(key);
    }
    hold.cycles = [...hold.cycles, reads].filter(({ size }) => size > 0);
  }

  private async report(cycle: CycleReads<TObservation>): Promise<void> {
    const watcherIds = new Set(
      Array.from(cycle.values()).flatMap((observations) =>
        observations.flatMap(({ subscriberIds }) => subscriberIds ?? []),
      ),
    );
    const readyIds: string[] = [];
    for (const watcherId of Array.from(watcherIds)) {
      const hold = this.held.get(watcherId);
      if (hold) this.holdBehind(hold, watcherId, cycle);
      else readyIds.push(watcherId);
    }
    await this.apply(readyIds, cycle);
  }

  private async apply(
    watcherIds: readonly string[],
    cycle: CycleReads<TObservation>,
  ): Promise<void> {
    if (watcherIds.length === 0 || !this.running || !this.callbacks) return;
    let refusedIds: ReadonlySet<string>;
    try {
      refusedIds = await this.callbacks.applyObservation({
        observations: readFor(watcherIds, Array.from(cycle.values()).flat()),
      });
    } catch (error) {
      refusedIds = new Set(watcherIds);
      if (this.running && error instanceof GitHubWatcherStoreUnreadableError)
        this.rescanRetryAt = Date.now() + RESCAN_RETRY_DELAY_MS;
      if (this.running && watcherIds.some((id) => !this.held.has(id)))
        logMainProcessWarn(
          'GitHub watcher updates were not saved. They will be applied again.',
          error,
        );
    }
    if (!this.running) return;
    for (const watcherId of watcherIds) {
      const hold = this.held.get(watcherId);
      const queue = hold?.cycles[0] === cycle ? hold.cycles : undefined;
      if (refusedIds.has(watcherId)) {
        const refusals = hold?.refusals ?? 0;
        this.held.set(watcherId, {
          cycles: queue ?? [
            this.cycleFor(watcherId, cycle),
            ...(hold?.cycles ?? []),
          ],
          equalReads: hold?.equalReads ?? new Map<string, EqualReads>(),
          refusals: refusals + 1,
          retryAt:
            Date.now() + withJitter(githubResourceBackoffDelayMs(refusals)),
        });
      } else if (
        hold &&
        queue &&
        queue.length > 1 &&
        this.isListed(watcherId)
      ) {
        this.held.set(watcherId, {
          ...hold,
          cycles: queue.slice(1),
          refusals: 0,
          retryAt: Date.now(),
        });
      } else if (queue) this.held.delete(watcherId);
    }
  }
}
