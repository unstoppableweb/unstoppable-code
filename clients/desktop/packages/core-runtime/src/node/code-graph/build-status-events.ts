import type {
  WORKER_CODE_GRAPH_STREAM_DEFINITIONS,
  WorkerCodeGraphEventsItem,
} from '@canopy/protocol/canopy-core';

import type { CanopyDispatcherStreamHandlerMap } from '../../runtime/types';

export type CodeGraphBuildStatusEvent = WorkerCodeGraphEventsItem;

export interface CodeGraphBuildStatusEventSource {
  building(): CodeGraphBuildStatusEvent[];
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
          if (sink.emit(event) === null) unsubscribe();
        });
        return Promise.resolve(unsubscribe);
      },
    },
  };
}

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
        } catch {}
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
