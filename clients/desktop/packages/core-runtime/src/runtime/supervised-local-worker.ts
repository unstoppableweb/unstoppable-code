import type { LocalWorkerTransport } from './local-worker-transport';
import type {
  InProcessWorkerBindingForwarders,
  LocalWorkerBindingClient,
} from './local-worker-binding-client';
import {
  directed,
  type BoundOperation,
  type WorkerBindingDefinitions,
} from './local-worker-binding-wire';
import { canopyUnavailableError } from './errors';
import {
  WORKER_EXECUTOR_RECEIPTS_MAX,
  type WorkerExecutorReceipt,
} from './worker-executor-receipts';

export interface SupervisedLocalWorker {
  readonly forwarders: InProcessWorkerBindingForwarders;
  readonly transport: LocalWorkerTransport;
  attach(client: LocalWorkerBindingClient): void;
  attached(): boolean;
  incarnation(): number;
}

interface SentKeys {
  readonly keys: Set<string>;
  evicted: boolean;
}

interface Attached {
  readonly client: LocalWorkerBindingClient;
  readonly sent: SentKeys;
}

const keyOf = (operation: string, idempotencyKey: string): string =>
  `${operation}\u0000${idempotencyKey}`;

function remember(sent: SentKeys, key: string): void {
  const { keys } = sent;
  keys.delete(key);
  keys.add(key);
  for (const oldest of keys) {
    if (keys.size <= WORKER_EXECUTOR_RECEIPTS_MAX) break;
    keys.delete(oldest);
    sent.evicted = true;
  }
}

export function createSupervisedLocalWorker(options: {
  readonly definitions: WorkerBindingDefinitions;
}): SupervisedLocalWorker {
  const { definitions } = options;
  let current: Attached | null = null;
  let attaches = 0;
  const lost: SentKeys = { keys: new Set(), evicted: false };
  const retire = (attached: Attached): void => {
    if (current !== attached) return;
    current = null;
    for (const key of attached.sent.keys) remember(lost, key);
    if (attached.sent.evicted) lost.evicted = true;
    attached.sent.keys.clear();
  };
  const live = (): Attached | null =>
    current !== null && !current.client.signal.aborted ? current : null;
  const unavailable = (definition: BoundOperation['definition']): Error =>
    directed(definition, canopyUnavailableError());
  const sendInstruction = (
    name: string,
    run: (client: LocalWorkerBindingClient) => Promise<unknown>,
    idempotencyKey: string | undefined,
  ): Promise<unknown> => {
    const attached = live();
    const definition = definitions.instructions[name];
    if (attached === null)
      return Promise.reject(
        definition === undefined
          ? canopyUnavailableError()
          : unavailable(definition),
      );
    if (idempotencyKey !== undefined)
      remember(attached.sent, keyOf(name, idempotencyKey));
    return run(attached.client);
  };

  const queries: InProcessWorkerBindingForwarders['queries'] =
    Object.fromEntries(
      Object.entries(definitions.queries).map(([name, definition]) => [
        name,
        (params, context) => {
          const attached = live();
          return attached === null
            ? Promise.reject(unavailable(definition))
            : attached.client.forwarders.queries[name](params, context);
        },
      ]),
    );
  const instructions: InProcessWorkerBindingForwarders['instructions'] =
    Object.fromEntries(
      Object.keys(definitions.instructions).map((name) => [
        name,
        (params, context) =>
          sendInstruction(
            name,
            (client) => client.forwarders.instructions[name](params, context),
            context.metadata?.idempotencyKey,
          ),
      ]),
    );
  const streams: InProcessWorkerBindingForwarders['streams'] =
    Object.fromEntries(
      Object.entries(definitions.streams).map(([name, definition]) => [
        name,
        (params, context, sink) => {
          const attached = live();
          return attached === null
            ? Promise.reject(unavailable(definition))
            : attached.client.forwarders.streams[name](params, context, sink);
        },
      ]),
    );

  const receipt = (
    operation: string,
    idempotencyKey: string,
  ): Promise<WorkerExecutorReceipt | null> => {
    const key = keyOf(operation, idempotencyKey);
    const attached = live();
    if (attached?.sent.keys.has(key))
      return attached.client.receipt(operation, idempotencyKey);
    if (lost.keys.has(key) || lost.evicted)
      return Promise.reject(canopyUnavailableError());
    if (attached?.sent.evicted)
      return attached.client.receipt(operation, idempotencyKey);
    return Promise.resolve(null);
  };
  const releaseReceipt = (operation: string, idempotencyKey: string): void => {
    const key = keyOf(operation, idempotencyKey);
    lost.keys.delete(key);
    const attached = live();
    if (
      attached !== null &&
      (attached.sent.keys.delete(key) || attached.sent.evicted)
    )
      attached.client.releaseReceipt(operation, idempotencyKey);
  };

  return {
    forwarders: { queries, instructions, streams },
    transport: {
      instructions: definitions.instructions,
      instruction: (name, params, { metadata, signal }) =>
        sendInstruction(
          name,
          (client) => client.instruction(name, params, { metadata, signal }),
          metadata?.idempotencyKey,
        ),
      receipt,
      releaseReceipt,
    },
    attach: (client): void => {
      if (current !== null) {
        const previous = current;
        retire(previous);
        previous.client.close();
      }
      const attached: Attached = {
        client,
        sent: { keys: new Set(), evicted: false },
      };
      attaches += 1;
      current = attached;
      const onStop = (): void => retire(attached);
      if (client.signal.aborted) onStop();
      else client.signal.addEventListener('abort', onStop, { once: true });
    },
    attached: (): boolean => live() !== null,
    incarnation: (): number => attaches,
  };
}
