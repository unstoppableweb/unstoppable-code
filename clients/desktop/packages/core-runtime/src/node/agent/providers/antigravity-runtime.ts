import {
  ANTIGRAVITY_RUNTIME_INSTRUCTION_DEFINITIONS,
  ANTIGRAVITY_RUNTIME_QUERY_DEFINITIONS,
  ANTIGRAVITY_RUNTIME_STREAM_DEFINITIONS,
  type WorkerAntigravityRuntimeStatus as Status,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import { untilCallAborted } from '../../../runtime/until-call-aborted';

type Phase = 'downloading' | 'verifying';
interface Host {
  readonly version: string;
  readonly supported: boolean;
  read(): Promise<Status>;
  install(signal: AbortSignal, report: (phase: Phase) => void): Promise<void>;
  allowsDownload(): boolean;
}

interface Download {
  readonly origin: string;
  readonly controller: AbortController;
  readonly waiters: Map<string, (result: Status) => void>;
  readonly done: Promise<Status>;
  phase: Phase;
}

/** One coordinator per bundled worker and canonical data root. No host paths
 * or installer exceptions cross the worker binding. */
export function createAntigravityRuntimeModule(host: Host): RuntimeModule {
  const base = {
    version: host.version,
    get supported(): boolean {
      return host.supported;
    },
    managed: false,
  };
  const listeners = new Set<(id: string, phase: Phase) => void>();
  // During rollback a successor has no active download yet. Remember its
  // cancellation so it cannot start a fresh download for a closed window.
  const queued = new Map<string, AbortController>();
  let running: Download | undefined;
  let stopping = false;

  function report(download: Download, phase: Phase): void {
    download.phase = phase;
    for (const id of download.waiters.keys()) {
      for (const listener of listeners) listener(id, phase);
    }
  }

  async function run(download: Download): Promise<Status> {
    const { signal } = download.controller;
    try {
      report(download, 'downloading');
      await host.install(
        AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]),
        (phase) => {
          if (phase !== download.phase) report(download, phase);
        },
      );
      return await host.read();
    } catch {
      const current = await host.read();
      if (signal.aborted) return current;
      return {
        ...current,
        phase: 'failed',
        problem: host.allowsDownload() ? 'install' : 'disabled',
      };
    } finally {
      if (running === download) running = undefined;
    }
  }

  function start(origin: string): Download {
    // Begin work only after the first waiter has been registered.
    const download: Download = {
      origin,
      controller: new AbortController(),
      waiters: new Map(),
      phase: 'downloading',
      done: Promise.resolve().then(() => run(download)),
    };
    return download;
  }

  async function cancel(id: string, signal?: AbortSignal): Promise<boolean> {
    const waiting = queued.get(id);
    if (waiting) {
      waiting.abort();
      return true;
    }
    const download = running;
    const detach = download?.waiters.get(id);
    if (!download || !detach) return false;
    if (id === download.origin) {
      download.controller.abort();
      // The download is already aborted; an abandoned call stops waiting
      // for it to wind down.
      await (signal ? untilCallAborted(download.done, signal) : download.done);
    } else {
      download.waiters.delete(id);
      detach({ ...base, phase: download.phase, detached: true });
    }
    return true;
  }

  async function install(id: string, signal: AbortSignal): Promise<Status> {
    if (stopping || queued.has(id) || running?.waiters.has(id))
      throw new CanopyOperationError({
        kind: stopping ? 'unavailable' : 'invalid_argument',
        message: 'The runtime install cannot start.',
        retry: { kind: 'never' },
      });
    if (running?.controller.signal.aborted) {
      const waiting = new AbortController();
      queued.set(id, waiting);
      try {
        while (running?.controller.signal.aborted) {
          const settled = await running.done;
          if (stopping || waiting.signal.aborted || settled.managed)
            return settled;
        }
      } finally {
        queued.delete(id);
      }
    }
    signal.throwIfAborted();
    if (!host.supported)
      return { ...base, phase: 'failed', problem: 'unsupported' };
    const download = (running ??= start(id));
    const detached = new Promise<Status>((resolve) => {
      download.waiters.set(id, resolve);
    });
    const abort = (): void => {
      void cancel(id).catch(() => undefined);
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([download.done, detached]);
    } finally {
      signal.removeEventListener('abort', abort);
      download.waiters.delete(id);
    }
  }

  async function stop(): Promise<void> {
    stopping = true;
    listeners.clear();
    running?.controller.abort();
    await running?.done;
  }

  return defineRuntimeModule({
    name: 'worker.agent.provider.antigravityRuntime',
    plane: 'worker',
    services: [
      {
        name: 'worker.agent.provider.antigravityRuntime',
        plane: 'worker',
        stop: { 4: stop },
      },
    ],
    definitions: {
      queries: ANTIGRAVITY_RUNTIME_QUERY_DEFINITIONS,
      instructions: ANTIGRAVITY_RUNTIME_INSTRUCTION_DEFINITIONS,
      streams: ANTIGRAVITY_RUNTIME_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'worker.agent.provider.antigravityRuntime.status': async () => {
          const status = await host.read();
          return running
            ? { ...base, managed: status.managed, phase: running.phase }
            : status;
        },
      },
      instructions: {
        'worker.agent.provider.antigravityRuntime.install': (
          { operationId },
          { signal },
        ) => install(operationId, signal),
        'worker.agent.provider.antigravityRuntime.cancel': async (
          { operationId },
          { signal },
        ) => ({ cancelled: await cancel(operationId, signal) }),
      },
      streams: {
        'worker.agent.provider.antigravityRuntime.progress': (
          { operationId },
          _context,
          sink,
        ) => {
          const listener = (id: string, phase: Phase): void => {
            if (
              id === operationId &&
              sink.emit({ operationId, phase }) === null
            )
              listeners.delete(listener);
          };
          listeners.add(listener);
          return Promise.resolve(() => {
            listeners.delete(listener);
          });
        },
      },
    },
  });
}
