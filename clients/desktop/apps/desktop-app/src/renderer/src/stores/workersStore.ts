import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  WorkerCardData,
  WorkerExitedEvent,
  WorkerStartedEvent,
  WorkerStatus,
  WorkerUpdatedEvent,
} from '@canopy/desktop-shared/types';

const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 15_000;

type WorkerEvent =
  | { readonly type: 'started'; readonly event: WorkerStartedEvent }
  | { readonly type: 'updated'; readonly event: WorkerUpdatedEvent }
  | { readonly type: 'exited'; readonly event: WorkerExitedEvent };

let subscribed = false;
let listing: Promise<void> | null = null;
let pendingEvents: WorkerEvent[] | null = null;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelayMs = FIRST_RETRY_MS;

const UNSETTLED_STATUSES: ReadonlySet<WorkerStatus> = new Set<WorkerStatus>([
  'queued',
  'starting',
  'running',
]);

export function isWorkerUnsettled(status: WorkerStatus): boolean {
  return UNSETTLED_STATUSES.has(status);
}

interface WorkersState {
  unavailable: boolean;
  workers: Map<string, WorkerCardData>;
  initialize: () => Promise<void>;
  cancel: (workerId: string) => Promise<void>;
  retry: (workerId: string) => Promise<void>;
}

export interface WorkersStoreE2eControls {
  setWorkers: (workers: WorkerCardData[]) => void;
  patchWorker: (workerId: string, patch: Partial<WorkerCardData>) => void;
  removeWorker: (workerId: string) => void;
}

declare global {
  interface Window {
    __CANOPY_E2E_WORKER_ACTIONS__?: {
      cancel: string[];
      retry: string[];
    };
  }
}

function insertWorker(
  workers: Map<string, WorkerCardData>,
  worker: WorkerCardData,
): Map<string, WorkerCardData> {
  const next = new Map(workers);
  next.set(worker.workerId, worker);
  return next;
}

function patchWorker(
  workers: Map<string, WorkerCardData>,
  workerId: string,
  patch: Partial<WorkerCardData>,
): Map<string, WorkerCardData> {
  const existing = workers.get(workerId);
  if (!existing) {
    return workers;
  }
  const next = new Map(workers);
  next.set(workerId, { ...existing, ...patch, workerId });
  return next;
}

function removeWorker(
  workers: Map<string, WorkerCardData>,
  workerId: string,
): Map<string, WorkerCardData> {
  if (!workers.has(workerId)) {
    return workers;
  }
  const next = new Map(workers);
  next.delete(workerId);
  return next;
}

function applyWorkerEvent(
  workers: Map<string, WorkerCardData>,
  item: WorkerEvent,
): Map<string, WorkerCardData> {
  switch (item.type) {
    case 'started':
      return insertWorker(workers, item.event.worker);
    case 'updated':
      return patchWorker(workers, item.event.workerId, item.event.patch);
    case 'exited':
      return removeWorker(workers, item.event.workerId);
  }
}

function receiveWorkerEvent(item: WorkerEvent): void {
  if (pendingEvents !== null) {
    pendingEvents.push(item);
    return;
  }
  useWorkersStore.setState((state) => ({
    workers: applyWorkerEvent(state.workers, item),
  }));
}

function subscribeToWorkerEvents(): void {
  if (subscribed) return;
  subscribed = true;
  window.api.workers.onStarted((event) => {
    receiveWorkerEvent({ type: 'started', event });
  });
  window.api.workers.onUpdated((event) => {
    receiveWorkerEvent({ type: 'updated', event });
  });
  window.api.workers.onExited((event) => {
    receiveWorkerEvent({ type: 'exited', event });
  });
}

function scheduleListRetry(): void {
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void listWorkers();
  }, retryDelayMs);
  retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_MS);
}

async function readWorkers(): Promise<void> {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  pendingEvents = [];
  let listed: Map<string, WorkerCardData> | null = null;
  try {
    const cards = await window.api.workers.list();
    listed = new Map(cards.map((card) => [card.workerId, card]));
    retryDelayMs = FIRST_RETRY_MS;
  } catch (error) {
    if (retryDelayMs === FIRST_RETRY_MS) reportClientAppError(error);
    scheduleListRetry();
  }
  const events = pendingEvents;
  pendingEvents = null;
  useWorkersStore.setState((state) => ({
    unavailable: listed === null,
    workers: events.reduce(applyWorkerEvent, listed ?? state.workers),
  }));
}

function listWorkers(): Promise<void> {
  listing ??= readWorkers().finally(() => {
    listing = null;
  });
  return listing;
}

export const useWorkersStore = create<WorkersState>(() => ({
  unavailable: false,
  workers: new Map<string, WorkerCardData>(),

  initialize: async (): Promise<void> => {
    subscribeToWorkerEvents();
    await listWorkers();
  },

  cancel: async (workerId: string): Promise<void> => {
    if (__CANOPY_E2E__) {
      window.__CANOPY_E2E_WORKER_ACTIONS__?.cancel.push(workerId);
    }
    await window.api.workers.cancel(workerId);
  },

  retry: async (workerId: string): Promise<void> => {
    if (__CANOPY_E2E__) {
      window.__CANOPY_E2E_WORKER_ACTIONS__?.retry.push(workerId);
    }
    await window.api.workers.retry(workerId);
  },
}));

export function createWorkersStoreE2eControls(): WorkersStoreE2eControls {
  return {
    setWorkers: (workers: WorkerCardData[]): void => {
      useWorkersStore.setState({
        workers: new Map(workers.map((worker) => [worker.workerId, worker])),
      });
    },
    patchWorker: (workerId: string, patch: Partial<WorkerCardData>): void => {
      useWorkersStore.setState((state) => ({
        workers: patchWorker(state.workers, workerId, patch),
      }));
    },
    removeWorker: (workerId: string): void => {
      useWorkersStore.setState((state) => ({
        workers: removeWorker(state.workers, workerId),
      }));
    },
  };
}
