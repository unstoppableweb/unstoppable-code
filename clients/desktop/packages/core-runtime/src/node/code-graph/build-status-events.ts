import type {
  WORKER_CODE_GRAPH_STREAM_DEFINITIONS,
  WorkerCodeGraphEventsItem,
} from '@canopy/protocol/canopy-core';

import type { CanopyDispatcherStreamHandlerMap } from '../../runtime/types';

/*
 * `worker.codeGraph.events` (CAN-9073): one host's worktree graph build
 * status. A stream opens with every worktree building now, then gets each
 * change. Closing a stream only unsubscribes; it never cancels builds.
 */

export type CodeGraphBuildStatusEvent = WorkerCodeGraphEventsItem;

/** The statuses one host's build scheduler reports, as the stream serves them. */
export interface CodeGraphBuildStatusEventSource {
  /** Every worktree whose build is running now. */
  building(): CodeGraphBuildStatusEvent[];
  /** Calls `listener` with each status change; returns the unsubscribe. */
  subscribe(listener: (event: CodeGraphBuildStatusEvent) => void): () => void;
}

export interface WorkerCodeGraphStatusStreamHandlers {
  streams: Pick<
    CanopyDispatcherStreamHandlerMap<
      typeof WORKER_CODE_GRAPH_STREAM_DEFINITIONS
    >,
    'worker.codeGraph.events'
  >;
}

/** `worker.codeGraph.events` over one host's build statuses (CAN-9073). */
export function createWorkerCodeGraphStatusStreamHandlers(
  source: CodeGraphBuildStatusEventSource,
): WorkerCodeGraphStatusStreamHandlers {
  return {
    streams: {
      'worker.codeGraph.events': (
        _params,
        _context,
        sink,
      ): Promise<(() => void) | void> => {
        for (const event of source.building()) {
          if (sink.emit(event) === null) return Promise.resolve();
        }
        let unsubscribe = (): void => undefined;
        unsubscribe = source.subscribe((event): void => {
          // The sink refuses items once the stream has ended, including when
          // a slow client overflows its buffer.
          if (sink.emit(event) === null) unsubscribe();
        });
        return Promise.resolve(unsubscribe);
      },
    },
  };
}

/**
 * Keeps one scheduler's worktree build statuses and fans each change out to
 * any number of subscribers. Scheduler keys are `${workspaceId}/${worktreeId}`;
 * any other key, such as a workspace base graph's, is not a worktree status.
 */
export function createCodeGraphBuildStatusEvents(): CodeGraphBuildStatusEventSource & {
  record(key: string, status: CodeGraphBuildStatusEvent['status']): void;
} {
  const building = new Map<string, CodeGraphBuildStatusEvent>();
  const listeners = new Set<(event: CodeGraphBuildStatusEvent) => void>();
  return {
    record: (key, status): void => {
      const separator = key.lastIndexOf('/');
      if (separator <= 0 || separator === key.length - 1 || key.includes(':'))
        return;
      const event: CodeGraphBuildStatusEvent = {
        workspaceId: key.slice(0, separator),
        worktreeId: key.slice(separator + 1),
        status,
      };
      if (status === 'building') building.set(key, event);
      else building.delete(key);
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // A failing subscriber never stops the others or the scheduler.
        }
      }
    },
    building: () => [...building.values()],
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}
