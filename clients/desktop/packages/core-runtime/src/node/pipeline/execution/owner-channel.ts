import {
  PipelineHostRequestBroker,
  createWorkerPipelineHostRequestHandlers,
  type PipelineHostSubscription,
  type WorkerPipelineHostRequestHandlers,
} from './host-requests';

type OwnerAdmission = (
  candidate: PipelineHostSubscription,
  install: () => () => void,
  obsolete: () => boolean,
) => Promise<() => void>;

export interface PipelineOwnerChannel {
  readonly broker: PipelineHostRequestBroker;
  readonly handlers: WorkerPipelineHostRequestHandlers;
  guardOwnerAdmission(guard: OwnerAdmission): () => void;
  ownerSubscribed(): boolean;
  onOwnerChange(listener: (subscribed: boolean) => void): () => void;
  onOwnerEpochEnd(listener: (replaced: boolean) => void): () => void;
  ownerWriterClients(): readonly string[] | undefined;
  ownerProcessId(): number | undefined;
}

interface OwnerSubscription {
  readonly processId?: number;
  readonly writerClients?: readonly string[];
  end(): void;
  unsubscribe(): void;
}

export function createPipelineOwnerChannel(): PipelineOwnerChannel {
  const broker = new PipelineHostRequestBroker({ announceWithdrawals: true });
  const listeners = new Set<(subscribed: boolean) => void>();
  const epochListeners = new Set<(replaced: boolean) => void>();
  let current: OwnerSubscription | null = null;
  let announced = false;
  let admission: OwnerAdmission | undefined;
  let requested = 0;
  let installed = 0;

  const sync = (): void => {
    const subscribed = current !== null;
    if (subscribed === announced) return;
    announced = subscribed;
    for (const listener of Array.from(listeners)) {
      try {
        listener(subscribed);
      } catch {}
    }
  };

  const epochEnded = (replaced: boolean): void => {
    for (const listener of Array.from(epochListeners)) {
      try {
        listener(replaced);
      } catch {}
    }
  };

  const release = (subscription: OwnerSubscription): void => {
    subscription.unsubscribe();
    if (current !== subscription) return;
    current = null;
    epochEnded(false);
    sync();
  };

  return {
    broker,
    handlers: {
      instructions:
        createWorkerPipelineHostRequestHandlers(broker).instructions,
      streams: {
        'worker.pipeline.hostRequests': (
          params,
          context,
          sink,
        ): Promise<() => void> => {
          const guard = admission;
          const ordinal = ++requested;
          const obsolete = (): boolean =>
            context.signal.aborted || ordinal < installed;
          const install = (): (() => void) => {
            if (guard) context.signal.throwIfAborted();
            if (ordinal < installed) {
              sink.end('completed');
              return () => undefined;
            }
            installed = ordinal;
            const replaced = current;
            if (replaced) {
              current = null;
              replaced.end();
              replaced.unsubscribe();
              epochEnded(true);
            }
            let stop: (() => void) | null = null;
            let stopped = false;
            const subscription: OwnerSubscription = {
              ...(params.processId !== undefined && {
                processId: params.processId,
              }),
              ...(params.writerClients && {
                writerClients: Object.freeze([...params.writerClients]),
              }),
              end: () => sink.end('completed'),
              unsubscribe: () => {
                stopped = true;
                stop?.();
              },
            };
            current = subscription;
            stop = broker.subscribe(
              (item) => {
                if (sink.emit(item) === null) release(subscription);
              },
              params.serves ? { serves: params.serves } : {},
            );
            if (stopped) stop();
            sync();
            return () => release(subscription);
          };
          return guard
            ? guard(params, install, obsolete)
            : Promise.resolve(install());
        },
      },
    },
    guardOwnerAdmission(guard) {
      admission = guard;
      return () => {
        if (admission === guard) admission = undefined;
      };
    },
    ownerSubscribed: () => current !== null,
    ownerWriterClients: () => current?.writerClients,
    ownerProcessId: () => current?.processId,
    onOwnerChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onOwnerEpochEnd(listener) {
      epochListeners.add(listener);
      return () => {
        epochListeners.delete(listener);
      };
    },
  };
}
