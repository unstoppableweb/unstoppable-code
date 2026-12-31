import {
  CORE_WORKSPACE_COMMITTED_EVENT,
  CORE_WORKSPACE_EVENT_FAMILY,
  CORE_WORKSPACE_INVALIDATED_EVENT,
  CoreWorkspaceCommittedPayloadSchema,
  type CanopyEvent,
} from '@canopy/protocol/canopy-core';
import { toCanopyClientError } from '../errors';
import { createCanopyEventSubscription } from './subscription';
import type { CanopyEventsConnection, CanopyEventSubscription } from './types';

export interface CanopyWorkspaceInvalidationPlan {
  readonly broad: boolean;
  readonly index: boolean;
  readonly workspaces: readonly string[];
  readonly manifests: readonly string[];
  readonly worktreeLists: readonly string[];
  readonly commitId?: number;
  readonly revisions?: Readonly<Record<string, number>>;
}

export const CANOPY_WORKSPACE_BROAD_INVALIDATION: CanopyWorkspaceInvalidationPlan =
  Object.freeze({
    broad: true,
    index: true,
    workspaces: [],
    manifests: [],
    worktreeLists: [],
  });

export function planCanopyWorkspaceInvalidation(
  event: CanopyEvent,
  isOwnOrigin: (clientInstanceId: string) => boolean,
): CanopyWorkspaceInvalidationPlan | null {
  if (event.name === CORE_WORKSPACE_INVALIDATED_EVENT)
    return CANOPY_WORKSPACE_BROAD_INVALIDATION;
  if (event.name !== CORE_WORKSPACE_COMMITTED_EVENT) return null;
  const parsed = CoreWorkspaceCommittedPayloadSchema.safeParse(event.payload);
  if (!parsed.success) return CANOPY_WORKSPACE_BROAD_INVALIDATION;
  const { commit, changes, files = [], publishedBy } = parsed.data;
  if (publishedBy !== undefined && isOwnOrigin(publishedBy)) return null;
  const revisions: Record<string, number> = {};
  let index = false;
  const manifests = new Set<string>();
  const lists = new Set<string>();
  for (const file of files) {
    if (file.kind === 'index') index = true;
    else if (file.workspaceId === undefined) continue;
    else if (file.kind === 'manifest') manifests.add(file.workspaceId);
    else if (file.kind === 'worktrees') lists.add(file.workspaceId);
  }
  const workspaces = new Set<string>();
  for (const change of changes) {
    const key = resourceKey(change);
    if (key !== undefined) revisions[key] = change.revision;
    if (change.kind === 'index') index = true;
    else if (change.workspaceId === undefined) continue;
    else if (change.kind === 'workspace') {
      if (!manifests.has(change.workspaceId))
        workspaces.add(change.workspaceId);
    } else lists.add(change.workspaceId);
  }
  if (!index && workspaces.size + manifests.size + lists.size === 0)
    return null;
  const commitId = /^w5:(\d{1,15})$/.exec(commit)?.[1];
  return {
    broad: false,
    index,
    workspaces: Array.from(workspaces),
    manifests: Array.from(manifests),
    worktreeLists: Array.from(lists),
    ...(commitId !== undefined && { commitId: Number(commitId) }),
    revisions,
  };
}

function resourceKey(change: {
  readonly kind: 'index' | 'workspace' | 'worktreeList' | 'worktree';
  readonly workspaceId?: string;
  readonly worktreeId?: string;
}): string | undefined {
  if (change.kind === 'index') return 'workspaces';
  const { workspaceId, worktreeId } = change;
  if (workspaceId === undefined) return undefined;
  if (change.kind === 'workspace') return `workspace:${workspaceId}`;
  if (change.kind === 'worktreeList') return `worktrees:${workspaceId}`;
  return worktreeId === undefined
    ? undefined
    : `worktree:${workspaceId}/${worktreeId}`;
}

export interface CanopyWorkspaceEventBridgeOptions {
  isOwnOrigin(clientInstanceId: string): boolean;
  apply(plan: CanopyWorkspaceInvalidationPlan): Promise<void>;
  onError?(error: unknown): void;
  onDelivered?(event: CanopyEvent): void;
  onStreamChanged?(live: boolean): void;
  onInvalidated?(): void;
  maxReattachAttempts?: number;
  retryDelayMs?: number;
}

export const CANOPY_WORKSPACE_EVENT_RETRY_MS = 250;
const BROAD_ATTEMPTS = 3;
const RECOVERY_FIRST = 8;
const RECOVERY_CEILING = 128;

export interface CanopyWorkspaceEventBridge {
  attach(connection: CanopyEventsConnection): Promise<void>;
  state(authorityId: string): ReturnType<CanopyEventSubscription['state']>;
  close(): Promise<void>;
}

interface Attaching {
  readonly connection: CanopyEventsConnection;
  readonly settled: Promise<void>;
  signal: AbortSignal | undefined;
}

export function createCanopyWorkspaceEventBridge(
  options: CanopyWorkspaceEventBridgeOptions,
): CanopyWorkspaceEventBridge {
  const maxAttempts = options.maxReattachAttempts ?? Infinity;
  const retryDelay = options.retryDelayMs ?? CANOPY_WORKSPACE_EVENT_RETRY_MS;
  const backoff = (attempt: number): number =>
    retryDelay * Math.min(2 ** attempt, RECOVERY_CEILING);
  const report = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {}
  };
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (plan: CanopyWorkspaceInvalidationPlan): Promise<void> => {
    const run = queue.then(() => options.apply(plan));
    queue = run.catch(() => undefined);
    return run;
  };
  let closed = false;
  let current: CanopyEventsConnection | null = null;
  let attempts = 0;
  let openedAt: number | undefined;
  let reattachTimer: ReturnType<typeof setTimeout> | undefined;
  let streamSignal: AbortSignal | undefined;
  let continuityGeneration = 0;
  const notifyStream = (live: boolean): void => {
    try {
      options.onStreamChanged?.(live);
    } catch {}
  };
  const invalidate = (): void => {
    try {
      options.onInvalidated?.();
    } catch {}
  };
  const loseContinuity = (): void => {
    if (openedAt !== undefined && Date.now() - openedAt >= retryDelay)
      attempts = 0;
    openedAt = undefined;
    continuityGeneration += 1;
    broadOnOpen = true;
    notifyStream(false);
  };
  let recoveryOwed = false;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryDelay = retryDelay * RECOVERY_FIRST;
  let owedGeneration = 0;
  let broadOnOpen = false;
  const unavailable = new WeakSet<CanopyEventsConnection>();
  const watched = new WeakSet<AbortSignal>();
  let attaching: Attaching | null = null;
  const opening = (
    connection: CanopyEventsConnection,
  ): Promise<void> | undefined =>
    attaching?.connection === connection && !attaching.signal?.aborted
      ? attaching.settled
      : undefined;
  const subscribe = (connection: CanopyEventsConnection): Promise<void> => {
    const run = subscription.attach(wrap(connection));
    const entry: Attaching = {
      connection,
      settled: run.then(
        () => undefined,
        () => undefined,
      ),
      signal: undefined,
    };
    attaching = entry;
    void entry.settled.then(() => {
      if (attaching === entry) attaching = null;
    });
    return run;
  };

  const broad = async (): Promise<void> => {
    const generation = owedGeneration;
    await enqueue(CANOPY_WORKSPACE_BROAD_INVALIDATION);
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
    recoveryDelay = retryDelay * RECOVERY_FIRST;
    if (generation !== owedGeneration) recover();
    else recoveryOwed = false;
  };
  const recover = (): void => {
    if (closed || !recoveryOwed) return;
    broad().catch((error: unknown) => {
      invalidate();
      report(error);
      recoveryDelay = Math.min(
        recoveryDelay * 2,
        retryDelay * RECOVERY_CEILING,
      );
      scheduleRecovery();
    });
  };
  const scheduleRecovery = (): void => {
    if (closed || recoveryTimer !== undefined) return;
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      recover();
    }, recoveryDelay);
  };
  const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
    });
  const cover = async (signal: AbortSignal | undefined): Promise<void> => {
    invalidate();
    for (let attempt = 0; attempt < BROAD_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await pause(backoff(attempt - 1), signal);
      if (closed || signal?.aborted) return;
      if (recoveryOwed) {
        owedGeneration += 1;
        return;
      }
      try {
        await broad();
        return;
      } catch (error) {
        invalidate();
        report(error);
      }
    }
    owedGeneration += 1;
    recoveryOwed = true;
    invalidate();
    scheduleRecovery();
  };

  const subscription = createCanopyEventSubscription({
    families: [CORE_WORKSPACE_EVENT_FAMILY],
    snapshot: () => {
      loseContinuity();
      return Promise.resolve(null);
    },
    handle: async (delivery) => {
      if (delivery.kind !== 'gap') {
        attempts = 0;
        try {
          options.onDelivered?.(delivery.event);
        } catch {}
      }
      const plan =
        delivery.kind === 'gap'
          ? CANOPY_WORKSPACE_BROAD_INVALIDATION
          : planCanopyWorkspaceInvalidation(delivery.event, (id) =>
              options.isOwnOrigin(id),
            );
      if (!plan) return;
      if (plan.broad) return cover(streamSignal);
      try {
        await enqueue(plan);
      } catch (error) {
        invalidate();
        report(error);
        await cover(streamSignal);
      }
    },
  });

  const handleOpenError = (
    connection: CanopyEventsConnection,
    error: unknown,
  ): void => {
    if (toCanopyClientError(error).payload.kind === 'capability_unavailable')
      unavailable.add(connection);
    else report(error);
  };

  const scheduleReattach = (connection: CanopyEventsConnection): void => {
    const { authorityId } = connection.identity;
    if (
      closed ||
      current !== connection ||
      connection.signal.aborted ||
      authorityId === null ||
      attempts >= maxAttempts ||
      reattachTimer !== undefined
    )
      return;
    reattachTimer = setTimeout(() => {
      reattachTimer = undefined;
      if (
        closed ||
        current !== connection ||
        connection.signal.aborted ||
        unavailable.has(connection)
      )
        return;
      attempts += 1;
      broadOnOpen = true;
      void subscribe(connection).catch((error: unknown) =>
        handleOpenError(connection, error),
      );
    }, backoff(attempts));
  };

  const wrap = (
    connection: CanopyEventsConnection,
  ): CanopyEventsConnection => ({
    get identity() {
      return connection.identity;
    },
    get manifest() {
      return connection.manifest;
    },
    get signal() {
      return connection.signal;
    },
    openStream: async (name, params, streamOptions) => {
      const signal = streamOptions?.signal;
      streamSignal = signal;
      if (attaching?.connection === connection) attaching.signal = signal;
      const continuity = continuityGeneration;
      if (signal && !watched.has(signal)) {
        watched.add(signal);
        signal.addEventListener(
          'abort',
          () => {
            if (current !== connection || streamSignal !== signal) return;
            loseContinuity();
            scheduleReattach(connection);
          },
          { once: true },
        );
      }
      const handle = await connection.openStream(name, params, {
        ...streamOptions,
        onFrame: (frame) => {
          if (
            frame.kind === 'end' &&
            current === connection &&
            streamSignal === signal
          )
            loseContinuity();
          else if (
            frame.kind !== 'end' &&
            current === connection &&
            streamSignal === signal &&
            planCanopyWorkspaceInvalidation(frame.item, (id) =>
              options.isOwnOrigin(id),
            )?.broad
          )
            invalidate();
          streamOptions?.onFrame?.(frame);
        },
      });
      if (
        current === connection &&
        streamSignal === signal &&
        continuity === continuityGeneration &&
        !connection.signal.aborted &&
        !signal?.aborted
      ) {
        openedAt = Date.now();
        notifyStream(true);
        if (broadOnOpen) {
          broadOnOpen = false;
          await cover(signal);
        }
      }
      return handle;
    },
    instruction: (name, params, instructionOptions) =>
      connection.instruction(name, params, instructionOptions),
  });

  return {
    async attach(connection): Promise<void> {
      if (closed || unavailable.has(connection)) return;
      const { authorityId } = connection.identity;
      if (current === connection && authorityId !== null) {
        const state = subscription.state(authorityId);
        if (state === 'open' || state === 'rehydrating') return;
        const joined = opening(connection);
        if (joined) return joined;
        if (reattachTimer !== undefined || attempts >= maxAttempts) return;
      }
      clearTimeout(reattachTimer);
      reattachTimer = undefined;
      current = connection;
      attempts = 0;
      loseContinuity();
      try {
        await subscribe(connection);
      } catch (error) {
        handleOpenError(connection, error);
      }
    },
    state: (authorityId) => subscription.state(authorityId),
    async close(): Promise<void> {
      closed = true;
      loseContinuity();
      current = null;
      clearTimeout(reattachTimer);
      reattachTimer = undefined;
      clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      await subscription.close();
      await queue;
    },
  };
}
