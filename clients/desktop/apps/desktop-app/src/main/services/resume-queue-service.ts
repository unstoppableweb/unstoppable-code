import { randomUUID } from 'node:crypto';
import {
  CORE_AGENT_RESUME_QUEUE_MAX_ERROR,
  CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED,
} from '@canopy/protocol/canopy-core';
import { RESUME_START_SPACING_MS } from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import type {
  ResumeQueueEntry,
  ResumeQueueItem,
  ResumeQueueSnapshot,
  ResumeQueueControl,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';

const NON_WORKTREE_CHAT_PROJECT_IDS = new Set<string>([
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

function hasWorktreeChatIdentity(
  target: Extract<ResumeQueueItem['target'], { kind: 'chat' }>,
): boolean {
  return (
    !NON_WORKTREE_CHAT_PROJECT_IDS.has(target.projectId) &&
    target.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

export interface ResumeQueueDaemonEnqueueRequest {
  readonly items: readonly ResumeQueueItem[];
  readonly automatic?: boolean;
  readonly admissionBlocked?: boolean;
  readonly dispatchingId?: string;
}

export interface ResumeQueueDependencies {
  readLiveAutomaticResumeInterruptionKeys?: (
    entries: NonNullable<ResumeQueueSnapshot['suppressedAutomaticResumes']>,
  ) => Promise<ReadonlySet<string> | null>;
  load: () => Promise<ResumeQueueSnapshot | null>;
  save: (snapshot: ResumeQueueSnapshot) => Promise<void>;
  getSnapshot?: () => Promise<ResumeQueueSnapshot>;
  enqueue?: (request: ResumeQueueDaemonEnqueueRequest) => Promise<{
    readonly snapshot: ResumeQueueSnapshot;
    readonly changed: boolean;
  }>;
  dispatch: (entry: ResumeQueueEntry) => Promise<'resumed' | 'skipped'>;
  reconcile: (entry: ResumeQueueEntry) => Promise<{
    status: 'waiting' | 'resumed' | 'skipped' | 'failed';
    error?: string;
  }>;
  now: () => number;
  changed: (snapshot: ResumeQueueSnapshot) => void;
}

function currentTarget(
  target: ResumeQueueItem['target'],
): ResumeQueueItem['target'] {
  if (target.kind !== 'chat' || !hasWorktreeChatIdentity(target)) return target;
  return {
    ...target,
    worktreeId: worktreeIdForSavedReference(
      target.projectId,
      target.worktreeId,
    ),
  };
}

export function currentResumeQueueEntry(
  entry: ResumeQueueEntry,
): ResumeQueueEntry {
  return { ...entry, target: currentTarget(entry.target) };
}

function rawResumeTargetKey(target: ResumeQueueItem['target']): string {
  return target.kind === 'chat'
    ? `chat:${target.projectId}/${target.worktreeId}/${target.chatId}`
    : `pipeline:${target.executionId}`;
}

export function resumeTargetKey(target: ResumeQueueItem['target']): string {
  return rawResumeTargetKey(currentTarget(target));
}

function resumeTargetKeyReferences(
  target: ResumeQueueItem['target'],
): string[] {
  const current = currentTarget(target);
  if (current.kind !== 'chat' || !hasWorktreeChatIdentity(current))
    return [rawResumeTargetKey(current)];
  return worktreeSavedReferences(current.projectId, current.worktreeId).map(
    (worktreeId) => rawResumeTargetKey({ ...current, worktreeId }),
  );
}

function sameResumeTarget(
  left: ResumeQueueItem['target'],
  right: ResumeQueueItem['target'],
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'pipeline' && right.kind === 'pipeline')
    return left.executionId === right.executionId;
  if (left.kind !== 'chat' || right.kind !== 'chat') return false;
  const currentLeft = currentTarget(left);
  const currentRight = currentTarget(right);
  return (
    left.projectId === right.projectId &&
    left.chatId === right.chatId &&
    currentLeft.kind === 'chat' &&
    currentRight.kind === 'chat' &&
    currentLeft.worktreeId === currentRight.worktreeId
  );
}

function targetFromChatKey(key: string): ResumeQueueItem['target'] | undefined {
  if (!key.startsWith('chat:')) return undefined;
  const parts = key.slice('chat:'.length).split('/');
  if (parts.length !== 3 || parts.some((part) => !part)) return undefined;
  const [projectId, worktreeId, chatId] = parts;
  if (!projectId || !worktreeId || !chatId) return undefined;
  return { kind: 'chat', projectId, worktreeId, chatId };
}

function suppressionIsLive(
  entry: NonNullable<ResumeQueueSnapshot['suppressedAutomaticResumes']>[number],
  liveKeys: ReadonlySet<string>,
): boolean {
  const target = targetFromChatKey(entry.targetKey);
  const keys = target ? resumeTargetKeyReferences(target) : [entry.targetKey];
  return keys.some((key) => liveKeys.has(`${key}:${entry.interruptionId}`));
}

const pending = (entry: ResumeQueueEntry): boolean =>
  entry.status === 'waiting' || entry.status === 'resuming';

const QUEUE_FULL_MESSAGE =
  'The resume queue is full. Finish or stop the current queue first.';

export class ResumeQueueEntryHeldError extends Error {
  override name: string = 'ResumeQueueEntryHeldError';
}

export class ResumeQueueEntryRetryError extends ResumeQueueEntryHeldError {
  override name = 'ResumeQueueEntryRetryError';
  constructor(
    message: string,
    readonly counts: boolean,
  ) {
    super(message);
  }
}

export function isTransientResumeQueueError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (error instanceof Error && error.name === 'TimeoutError') return true;
  const payload: unknown = (error as { payload?: unknown }).payload;
  if (typeof payload !== 'object' || payload === null) return false;
  const { kind, code, retry } = payload as {
    kind?: unknown;
    code?: unknown;
    retry?: { kind?: unknown };
  };
  return (
    (kind === 'unavailable' || kind === 'deadline_exceeded') &&
    code !== 'core.agent.usageLimit.unreadable' &&
    retry?.kind !== 'never'
  );
}

function boundError(error: string | undefined): string | undefined {
  return error === undefined
    ? undefined
    : error.slice(0, CORE_AGENT_RESUME_QUEUE_MAX_ERROR);
}

export class ResumeQueueService {
  private state: ResumeQueueSnapshot = {
    version: 1,
    revision: 0,
    paused: false,
    entries: [],
  };
  private initialized: Promise<void> | undefined;
  private mutations: Promise<unknown> = Promise.resolve();
  private busy = false;
  private tickDone: Promise<void> = Promise.resolve();
  private dispatchingId: string | undefined;
  private readonly heldIds = new Set<string>();
  private readonly refusedAt = new Map<string, number>();
  private refusals = 0;
  private handoffStartedId: string | undefined;
  private stopped = false;
  private admissionBlocked = false;
  private nextStartAt = 0;
  private storageError: Error | undefined;
  private stale = false;

  constructor(private readonly deps: ResumeQueueDependencies) {}

  snapshot(): ResumeQueueSnapshot {
    return structuredClone(this.state);
  }

  async readSnapshot(
    readFromDaemon?: () => Promise<ResumeQueueSnapshot>,
  ): Promise<ResumeQueueSnapshot> {
    await this.initialize().catch(() => undefined);
    const getSnapshot = readFromDaemon ?? this.deps.getSnapshot;
    if (this.storageError || this.stopped || !getSnapshot) {
      return this.snapshot();
    }
    const operation = this.mutations.then(async () => {
      if (this.storageError || this.stopped) return this.snapshot();
      try {
        this.state = await getSnapshot();
        this.stale = false;
      } catch (error) {
        if (!isTransientResumeQueueError(error)) this.failStorage(error);
      }
      return this.snapshot();
    });
    this.mutations = operation.catch(() => undefined);
    return operation;
  }

  initialize(): Promise<void> {
    return (this.initialized ??= (async (): Promise<void> => {
      const stored = await this.deps.load();
      if (stored) this.state = stored;
      const recovered = structuredClone(this.state);
      let changed = false;
      for (const entry of recovered.entries) {
        if (entry.status !== 'resuming') continue;
        const result = await this.deps
          .reconcile(currentResumeQueueEntry(entry))
          .catch(() => ({
            status: 'failed' as const,
            error:
              'Could not verify the interrupted resume. Check the session before trying again.',
          }));
        Object.assign(
          entry,
          result.error !== undefined
            ? { ...result, error: boundError(result.error) }
            : result,
        );
        changed = true;
      }
      if (changed) await this.commit(recovered);
      else this.deps.changed(this.snapshot());
    })().catch((error: unknown) => {
      if (!isTransientResumeQueueError(error)) this.failStorage(error);
      else if (!this.storageError) this.initialized = undefined;
      throw error;
    }));
  }

  private failStorage(error: unknown): void {
    this.storageError =
      error instanceof Error ? error : new Error(String(error));
    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      paused: true,
      error:
        'The resume queue could not be saved or loaded. No more sessions will start. Restart the app to retry.',
    };
    this.deps.changed(this.snapshot());
  }

  private async commit(next: ResumeQueueSnapshot): Promise<void> {
    next.revision = this.state.revision + 1;
    try {
      await this.deps.save(next);
    } catch (error) {
      if (!isTransientResumeQueueError(error)) this.failStorage(error);
      throw error;
    }
    this.state = next;
    this.deps.changed(this.snapshot());
  }

  private async mutate<T>(fn: () => Promise<T>): Promise<T> {
    await this.initialize();
    const operation = this.mutations.then(async () => {
      if (this.storageError) throw this.storageError;
      if (this.stale && this.deps.getSnapshot) {
        try {
          this.state = await this.deps.getSnapshot();
          this.stale = false;
        } catch (error) {
          if (!isTransientResumeQueueError(error)) this.failStorage(error);
          throw error;
        }
      }
      return fn();
    });
    this.mutations = operation.catch(() => undefined);
    return operation;
  }

  async enqueue(
    items: ResumeQueueItem[],
    options: { automatic?: boolean } = {},
  ): Promise<ResumeQueueSnapshot> {
    return this.mutate(async () => {
      if (this.stopped) throw new Error('The application is shutting down.');
      const next = this.snapshot();
      if (options.automatic && (this.admissionBlocked || next.paused))
        return next;
      if (this.deps.enqueue) {
        try {
          const result = await this.deps.enqueue({
            items,
            ...(options.automatic ? { automatic: true } : {}),
            ...(this.admissionBlocked ? { admissionBlocked: true } : {}),
            ...(this.dispatchingId
              ? { dispatchingId: this.dispatchingId }
              : {}),
          });
          this.state = result.snapshot;
          if (result.changed) this.deps.changed(this.snapshot());
          return this.snapshot();
        } catch (error) {
          if (
            (error instanceof Error && error.message === QUEUE_FULL_MESSAGE) ||
            isTransientResumeQueueError(error)
          ) {
            if (isTransientResumeQueueError(error)) this.stale = true;
            throw error;
          }
          this.failStorage(error);
          throw error;
        }
      }
      const suppressed = options.automatic
        ? new Set([
            ...(next.suppressedAutomaticResumes ?? []).map(
              (entry) => `${entry.targetKey}:${entry.interruptionId}`,
            ),
            ...next.entries
              .filter((entry) => !pending(entry))
              .flatMap((entry) => {
                const keys = resumeTargetKeyReferences(entry.target);
                return [
                  entry.interruptionId,
                  ...(entry.target.kind === 'pipeline'
                    ? entry.target.statusReasonIds
                    : []),
                ].flatMap((id) => keys.map((key) => `${key}:${id}`));
              }),
          ])
        : undefined;
      const additions: ResumeQueueEntry[] = [];
      for (const item of items) {
        const normalizedItem = { ...item, target: currentTarget(item.target) };
        const referenceKeys = resumeTargetKeyReferences(normalizedItem.target);
        const isSuppressed = (id: string): boolean =>
          referenceKeys.some((key) => suppressed?.has(`${key}:${id}`));
        if (
          suppressed &&
          [
            normalizedItem.interruptionId,
            ...(normalizedItem.target.kind === 'pipeline'
              ? normalizedItem.target.statusReasonIds
              : []),
          ].some(isSuppressed)
        )
          continue;
        const matchingPending = [...next.entries, ...additions].filter(
          (entry) =>
            sameResumeTarget(entry.target, normalizedItem.target) &&
            pending(entry),
        );
        if (
          matchingPending.some(
            (entry) => entry.interruptionId === normalizedItem.interruptionId,
          )
        )
          continue;
        const queued = matchingPending.find(
          (entry) => entry.id !== this.dispatchingId,
        );
        if (queued) {
          next.entries = next.entries.filter((entry) => entry.id !== queued.id);
          const additionIndex = additions.findIndex(
            (entry) => entry.id === queued.id,
          );
          if (additionIndex >= 0) additions.splice(additionIndex, 1);
        }
        if (
          next.entries.some(
            (entry) =>
              sameResumeTarget(entry.target, normalizedItem.target) &&
              entry.interruptionId === normalizedItem.interruptionId &&
              entry.status === 'resumed',
          )
        )
          continue;
        additions.push({
          ...normalizedItem,
          id: randomUUID(),
          status: 'waiting',
          createdAt: this.deps.now(),
        });
      }
      if (!additions.length) return this.snapshot();
      if (next.entries.length + additions.length > 2000)
        throw new Error(
          'The resume queue is full. Finish or stop the current queue first.',
        );
      next.entries.push(...additions);
      await this.commit(next);
      return this.snapshot();
    });
  }

  async control(action: ResumeQueueControl): Promise<ResumeQueueSnapshot> {
    if (action === 'pause' || action === 'stop') this.admissionBlocked = true;
    return this.mutate(async () => {
      if (this.stopped) throw new Error('The application is shutting down.');
      const next = this.snapshot();
      if (action === 'pause') next.paused = true;
      else if (action === 'resume') next.paused = false;
      else if (action === 'stop') {
        next.paused = true;
        next.entries = next.entries.map((entry) =>
          entry.status === 'waiting' ||
          (entry.status === 'resuming' && entry.id !== this.handoffStartedId)
            ? { ...entry, status: 'stopped' }
            : entry,
        );
      } else if (action === 'dismiss') {
        if (next.entries.some(pending))
          throw new Error('The queue is still active.');
        const suppressed = new Map(
          (next.suppressedAutomaticResumes ?? []).map((entry) => [
            `${entry.targetKey}:${entry.interruptionId}`,
            entry,
          ]),
        );
        for (const entry of next.entries) {
          if (
            !entry.accountProxyConnectionId ||
            (entry.status !== 'stopped' &&
              entry.status !== 'failed' &&
              entry.status !== 'skipped')
          )
            continue;
          const targetKey = resumeTargetKey(entry.target);
          const interruptions =
            entry.target.kind === 'pipeline'
              ? [entry.interruptionId, ...entry.target.statusReasonIds]
              : [entry.interruptionId];
          for (const interruptionId of interruptions) {
            const existing = resumeTargetKeyReferences(entry.target)
              .map((key) => suppressed.get(`${key}:${interruptionId}`))
              .find((suppression) => suppression !== undefined);
            if (existing) continue;
            suppressed.set(`${targetKey}:${interruptionId}`, {
              targetKey,
              interruptionId,
            });
          }
        }
        const liveKeys =
          await this.deps.readLiveAutomaticResumeInterruptionKeys?.(
            Array.from(suppressed.values()),
          );
        next.suppressedAutomaticResumes = Array.from(suppressed.values())
          .filter((entry) => !liveKeys || suppressionIsLive(entry, liveKeys))
          .slice(-CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED);
        next.entries = [];
        next.paused = false;
      } else throw new Error('Invalid resume queue action.');
      await this.commit(next);
      if (action === 'resume' || action === 'dismiss')
        this.admissionBlocked = false;
      return this.snapshot();
    });
  }

  async pruneAutomaticResumeSuppressions(): Promise<void> {
    await this.mutate(async () => {
      const next = this.snapshot();
      const previous = next.suppressedAutomaticResumes ?? [];
      if (!previous.length) return;
      const liveKeys =
        await this.deps.readLiveAutomaticResumeInterruptionKeys?.(previous);
      if (!liveKeys) return;
      const retained = previous
        .filter((entry) => suppressionIsLive(entry, liveKeys))
        .slice(-CORE_AGENT_RESUME_QUEUE_MAX_SUPPRESSED);
      if (previous.length === retained.length) return;
      next.suppressedAutomaticResumes = retained;
      await this.commit(next);
    });
  }

  async tick(
    canDispatch:
      | boolean
      | ((entry: ResumeQueueEntry) => Promise<boolean | string>) = true,
  ): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    let settleTick: () => void = (): void => undefined;
    this.tickDone = new Promise<void>((resolve) => {
      settleTick = resolve;
    });
    try {
      await this.initialize();
      if (
        this.admissionBlocked ||
        this.state.paused ||
        this.deps.now() < this.nextStartAt
      )
        return;
      const entry = await this.mutate(async () => {
        if (this.stopped || this.admissionBlocked || this.state.paused)
          return undefined;
        let selectedId: string | undefined;
        const waitReasons = new Map<string, string>();
        const order = (id: string): number => this.refusedAt.get(id) ?? 0;
        for (const candidate of [...this.state.entries].sort(
          (left, right) => order(left.id) - order(right.id),
        )) {
          if (candidate.status !== 'waiting' || this.heldIds.has(candidate.id))
            continue;
          const projectedCandidate = currentResumeQueueEntry(candidate);
          const ready =
            typeof canDispatch === 'function'
              ? await canDispatch(projectedCandidate)
              : canDispatch;
          if (this.stopped || this.admissionBlocked || this.state.paused)
            return undefined;
          if (typeof ready === 'string') waitReasons.set(candidate.id, ready);
          else if (ready) {
            selectedId = candidate.id;
            break;
          }
        }
        const next = this.snapshot();
        let noted = false;
        for (const waiting of next.entries) {
          const reason = boundError(waitReasons.get(waiting.id));
          if (
            reason === undefined ||
            waiting.status !== 'waiting' ||
            waiting.error === reason
          )
            continue;
          waiting.error = reason;
          noted = true;
        }
        if (!selectedId) {
          if (noted) await this.commit(next);
          return undefined;
        }
        const selected = next.entries.find(
          (candidate) => candidate.id === selectedId,
        );
        if (!selected) return undefined;
        selected.status = 'resuming';
        await this.commit(next);
        this.dispatchingId = selected.id;
        return currentResumeQueueEntry(selected);
      });
      if (!entry) return;
      if (this.stopped || this.admissionBlocked || this.state.paused) {
        await this.finish(entry.id, 'waiting', entry.error);
        return;
      }
      let status: ResumeQueueEntry['status'];
      let error: string | undefined;
      let held = false;
      try {
        this.handoffStartedId = entry.id;
        status = await this.deps.dispatch(entry);
      } catch (failure) {
        if (this.stopped) return;
        held = failure instanceof ResumeQueueEntryHeldError;
        if (failure instanceof ResumeQueueEntryRetryError)
          this.refusedAt.set(entry.id, (this.refusals += 1));
        else if (held) this.heldIds.add(entry.id);
        status = held ? 'waiting' : 'failed';
        error = boundError(
          failure instanceof Error ? failure.message : String(failure),
        );
      }
      await this.finish(entry.id, status, error);
      if (status !== 'waiting') this.refusedAt.delete(entry.id);
      if (!held) this.nextStartAt = this.deps.now() + RESUME_START_SPACING_MS;
    } finally {
      this.busy = false;
      this.dispatchingId = undefined;
      this.handoffStartedId = undefined;
      settleTick();
    }
  }

  private async finish(
    id: string,
    status: ResumeQueueEntry['status'],
    error?: string,
  ): Promise<void> {
    await this.mutate(async () => {
      const next = this.snapshot();
      const entry = next.entries.find((candidate) => candidate.id === id);
      if (!entry || entry.status === 'stopped') return;
      entry.status = status;
      if (error) entry.error = boundError(error);
      else delete entry.error;
      await this.commit(next);
    });
  }

  isStopping(): boolean {
    return this.stopped;
  }

  stop(error?: string): void {
    this.stopped = true;
    this.admissionBlocked = true;
    if (error) {
      this.state = {
        ...this.state,
        revision: this.state.revision + 1,
        paused: true,
        error: this.state.error ?? boundError(error),
      };
      this.deps.changed(this.snapshot());
    }
  }
  async flush(): Promise<void> {
    await this.tickDone;
    await this.mutations;
  }
}
