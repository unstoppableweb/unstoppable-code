import {
  CATALOG_PLUGIN_MARKETPLACE_PROGRESS_FRAME_LIMIT,
  CATALOG_PLUGIN_MARKETPLACE_PROGRESS_OPERATION_LIMIT,
  type CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS,
  type CatalogMarketplaceOperationProgress,
  type CatalogPluginMarketplaceProgressItem,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyDispatcherStreamHandlerMap } from '../../runtime/types';

/*
 * CAN-9911 T06 (Q7): bounded progress for marketplace add and refresh, keyed
 * by caller scope and operation id (the write's idempotency key). Electron
 * main opens `core.catalog.pluginMarketplace.progress` for the key before it
 * sends the write and relays each frame to its windows, so moving add and
 * refresh to the daemon keeps their step progress.
 *
 * Bounds: each operation keeps its last `frameLimit` frames for a late
 * subscriber (sequence numbers keep counting, so a gap shows a drop), and at
 * most `operationLimit` operations are kept; the oldest is forgotten first.
 */

export type MarketplaceProgressStreamHandlers =
  CanopyDispatcherStreamHandlerMap<
    typeof CORE_CATALOG_PLUGIN_MARKETPLACE_PROGRESS_STREAM_DEFINITIONS
  >;

export interface MarketplaceProgressHubOptions {
  readonly frameLimit?: number;
  readonly operationLimit?: number;
}

type Listener = (item: CatalogPluginMarketplaceProgressItem) => void;

interface OperationFrames {
  sequence: number;
  frames: CatalogPluginMarketplaceProgressItem[];
  ended: boolean;
  readonly listeners: Set<Listener>;
}

function isTerminal(progress: CatalogMarketplaceOperationProgress): boolean {
  return progress.status === 'complete' || progress.status === 'error';
}

export class MarketplaceProgressHub {
  private readonly frameLimit: number;
  private readonly operationLimit: number;
  /** Insertion order is age order: the first key is the oldest operation. */
  private readonly operations = new Map<string, OperationFrames>();
  private disposed = false;

  constructor(options: MarketplaceProgressHubOptions = {}) {
    this.frameLimit = Math.max(
      1,
      options.frameLimit ?? CATALOG_PLUGIN_MARKETPLACE_PROGRESS_FRAME_LIMIT,
    );
    this.operationLimit = Math.max(
      1,
      options.operationLimit ??
        CATALOG_PLUGIN_MARKETPLACE_PROGRESS_OPERATION_LIMIT,
    );
  }

  private static key(scope: string, operationId: string): string {
    return `${scope}\0${operationId}`;
  }

  private entry(
    scope: string,
    operationId: string,
  ): OperationFrames | undefined {
    const key = MarketplaceProgressHub.key(scope, operationId);
    let entry = this.operations.get(key);
    if (entry === undefined) {
      if (this.operations.size >= this.operationLimit) {
        const idle = Array.from(this.operations).find(
          ([, candidate]) => candidate.listeners.size === 0,
        );
        if (!idle) return undefined;
        this.operations.delete(idle[0]);
      }
      entry = { sequence: 0, frames: [], ended: false, listeners: new Set() };
      this.operations.set(key, entry);
    }
    return entry;
  }

  emit(
    scope: string,
    operationId: string,
    progress: CatalogMarketplaceOperationProgress,
    refreshGeneration?: number,
  ): void {
    if (this.disposed) return;
    const entry = this.entry(scope, operationId);
    // Replay pressure must never fail a mutation.
    if (!entry || entry.ended) return;
    entry.sequence += 1;
    const item: CatalogPluginMarketplaceProgressItem = {
      operationId,
      sequence: entry.sequence,
      ...(refreshGeneration === undefined ? {} : { refreshGeneration }),
      progress: { ...progress },
    };
    entry.frames.push(item);
    if (entry.frames.length > this.frameLimit) entry.frames.shift();
    if (isTerminal(progress)) entry.ended = true;
    for (const listener of Array.from(entry.listeners)) {
      try {
        listener(item);
      } catch {
        // A failing subscriber never blocks delivery to others.
      }
    }
  }

  frames(
    scope: string,
    operationId: string,
  ): readonly CatalogPluginMarketplaceProgressItem[] {
    return (
      this.operations.get(MarketplaceProgressHub.key(scope, operationId))
        ?.frames ?? []
    );
  }

  /**
   * Replays the operation's kept frames, then delivers live ones. `onEnd`
   * runs once, after the terminal frame (at once when it was already kept).
   */
  subscribe(
    scope: string,
    operationId: string,
    deliver: Listener,
    onEnd: () => void,
  ): () => void {
    const entry = this.entry(scope, operationId);
    if (!entry)
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: 'Too many marketplace progress subscriptions.',
        retry: { kind: 'same_request' },
      });
    for (const item of entry.frames) deliver(item);
    if (entry.ended) {
      onEnd();
      return (): void => undefined;
    }
    const listener: Listener = (item) => {
      deliver(item);
      if (isTerminal(item.progress)) {
        entry.listeners.delete(listener);
        onEnd();
      }
    };
    entry.listeners.add(listener);
    return (): void => {
      entry.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.operations.clear();
  }
}

export function createMarketplaceProgressStreamHandlers(
  hub: MarketplaceProgressHub,
): MarketplaceProgressStreamHandlers {
  return {
    'core.catalog.pluginMarketplace.progress': (
      params,
      context,
      sink,
    ): Promise<() => void> => {
      let unsubscribe = (): void => undefined;
      let closed = false;
      unsubscribe = hub.subscribe(
        context.caller.principalId,
        params.operationId,
        (item) => {
          if (closed) return;
          if (sink.emit(item) === null) {
            closed = true;
            unsubscribe();
          }
        },
        () => {
          if (closed) return;
          closed = true;
          sink.end('completed');
        },
      );
      // Replay can run synchronously before subscribe returns its disposer.
      if (closed) unsubscribe();
      return Promise.resolve(() => {
        closed = true;
        unsubscribe();
      });
    },
  };
}

export interface MarketplaceProgressClient {
  openStream(
    name: 'core.catalog.pluginMarketplace.progress',
    params: { operationId: string },
    options: {
      signal: AbortSignal;
      onFrame: (
        frame:
          | {
              kind: 'item';
              cursor: { daemonEpoch: string; sequence: number };
              item: CatalogPluginMarketplaceProgressItem;
            }
          | { kind: 'end' },
      ) => void;
    },
  ): Promise<{ close(): void }>;
}

// Both read routes compare this revision across awaits. Never compare a new
// daemon's generation directly with a previous session's counter.
export class MarketplaceProgressRelay {
  private generation = 0;
  private running: { subscription: symbol; operationId: string } | null = null;
  private epoch: string | undefined;
  private observed = 0;

  refreshState(): {
    running: boolean;
    generation: number;
    operationId: string | null;
  } {
    return {
      running: this.running !== null,
      generation: this.generation,
      operationId: this.running?.operationId ?? null,
    };
  }

  /** Subscribe before sending so even a fast scan reaches the invoking window. */
  async run<T>(options: {
    client: MarketplaceProgressClient;
    operation: 'add' | 'refresh';
    operationId: string;
    signal: AbortSignal;
    onProgress?: (progress: CatalogMarketplaceOperationProgress) => void;
    send: () => Promise<T>;
  }): Promise<T> {
    const { operation, operationId, signal, client } = options;
    const subscription = Symbol();
    let lastSequence = 0;
    let closed = false;
    const finish = (): void => {
      if (this.running?.subscription === subscription) {
        this.running = null;
        this.generation += 1;
      }
      closed = true;
    };
    let handle: { close(): void } | undefined;
    try {
      handle = await client.openStream(
        'core.catalog.pluginMarketplace.progress',
        { operationId },
        {
          signal,
          onFrame: (frame) => {
            if (closed) return;
            if (frame.kind === 'end') {
              finish();
              return;
            }
            const { item } = frame;
            if (
              item.operationId !== operationId ||
              item.progress.operation !== operation ||
              item.sequence <= lastSequence
            )
              return;
            lastSequence = item.sequence;
            if (
              operation === 'refresh' &&
              item.refreshGeneration !== undefined
            ) {
              if (this.epoch !== frame.cursor.daemonEpoch) {
                this.epoch = frame.cursor.daemonEpoch;
                this.observed = 0;
                this.running = null;
              }
              // The wire counter belongs to one daemon. Keep a monotonic local
              // revision across reconnects and ignore stale replay for reads.
              if (item.refreshGeneration > this.observed) {
                this.generation += item.refreshGeneration - this.observed;
                this.observed = item.refreshGeneration;
                this.running = null;
                if (item.progress.status === 'running')
                  this.running = { subscription, operationId };
              }
            }
            if (item.progress.status !== 'running') finish();
            options.onProgress?.(item.progress);
          },
        },
      );
      return await options.send();
    } finally {
      finish();
      handle?.close();
    }
  }
}
