import type { DaemonHookQueue } from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import type * as RouteModule from '../../canopy-runtime/daemon-hook-queue-route';
import { CORE_HOOK_QUEUE_SCHEMA_REVISIONS } from '@canopy/protocol/canopy-core';
import { join } from 'node:path';
import { rename, writeFile } from 'node:fs/promises';
import {
  HookChatClaims,
  HookQueue,
  HookQueuePayloadStore,
  InitiatedWorkEngine,
  type InitiatedWorkRecoverableOrigin,
} from '@canopy/core-runtime/node/initiated-work';
import { OperationService } from '@canopy/core-runtime/node/operations';
import { OperationLedger } from '@canopy/core-runtime/node/operations/ledger';

export interface TestInitiatedWork {
  engine: InitiatedWorkEngine;
  hookChatClaims: HookChatClaims;
  hookQueue: HookQueue;
  operations: OperationService;
}

export function createTestInitiatedWork(
  dir: string,
  recoverableOrigins: readonly InitiatedWorkRecoverableOrigin[] = [],
): TestInitiatedWork {
  const operations = new OperationService({
    openLedger: (): OperationLedger =>
      OperationLedger.open(join(dir, 'operation-ledger.sqlite')),
  });
  return {
    operations,
    engine: new InitiatedWorkEngine({ operations, recoverableOrigins }),
    hookChatClaims: new HookChatClaims({ operations }),
    hookQueue: new HookQueue({
      operations,
      cancelPipeline: (operationId, queueId): Promise<boolean> =>
        operations.cancelQueuedPipeline(operationId, queueId),
      payloads: new HookQueuePayloadStore({
        directory: (): string => join(dir, 'hook-queue'),
        writeFileAtomically: (path, text): Promise<void> =>
          writeFile(path, text),
        quarantine: (path): Promise<void> =>
          rename(path, `${path}.damaged-${Date.now()}`),
      }),
    }),
  };
}

type TestDesktopRoute = ReturnType<
  typeof RouteModule.createDaemonHookQueueRoute
>;

export async function createRoutedHookQueue(
  dir: string,
  cwd: string,
  forceSignal?: AbortSignal,
  onForceAnswered?: () => void,
  recoverableOrigins: readonly InitiatedWorkRecoverableOrigin[] = [],
): Promise<{
  readonly runtime: TestInitiatedWork;
  readonly route: TestDesktopRoute;
  replaceDesktop(): Promise<TestDesktopRoute>;
  stopDaemon(): void;
  startDaemon(): Promise<void>;
}> {
  const { createDaemonHookQueue } =
    await import('@canopy/core-runtime/node/initiated-work/daemon-hook-queue');
  const { createDaemonHookQueueRoute } =
    await import('../../canopy-runtime/daemon-hook-queue-route');
  const checkoutDir = (): Promise<string> => Promise.resolve(cwd);
  const start = (): TestDaemon => {
    const operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(dir, 'operation-ledger.sqlite')),
    });
    const engine = new InitiatedWorkEngine({ operations, recoverableOrigins });
    const daemon = createDaemonHookQueue({
      dataRoot: dir,
      operations,
      checkoutDir,
    });
    return {
      daemon,
      runtime: {
        engine,
        operations,
        hookQueue: daemon.queue,
        hookChatClaims: daemon.claims,
      },
    };
  };
  let served = start();
  let reachable = Promise.withResolvers<void>();
  reachable.resolve();
  let connection = new AbortController();
  const desktop = (): TestDesktopRoute =>
    createDaemonHookQueueRoute({
      client: async () => {
        await reachable.promise;
        connection = new AbortController();
        return connectDesktop(
          served.daemon,
          connection,
          forceSignal,
          onForceAnswered,
        ) as never;
      },
      getOperation: (id) => served.runtime.operations.get(id),
      cancelQueuedPipeline: (id, queueId) =>
        served.runtime.operations.cancelQueuedPipeline(id, queueId),
      base: checkoutDir,
      onError: () => undefined,
    });
  let route = desktop();
  let run = 0;
  return {
    get runtime() {
      return served.runtime;
    },
    get route() {
      return route;
    },
    async replaceDesktop() {
      route.close();
      await served.runtime.operations.runAsOwner('desktop-' + ++run);
      route = desktop();
      return route;
    },
    stopDaemon(): void {
      reachable = Promise.withResolvers<void>();
      connection.abort();
      served.runtime.operations.close();
    },
    async startDaemon(): Promise<void> {
      served = start();
      await served.runtime.operations.runAsOwner('desktop-' + run);
      reachable.resolve();
      await route.queue.attachedOwnerClient?.();
    },
  };
}

interface TestDaemon {
  daemon: DaemonHookQueue;
  runtime: TestInitiatedWork;
}

function connectDesktop(
  daemon: DaemonHookQueue,
  stop: AbortController,
  forceSignal?: AbortSignal,
  onForceAnswered?: () => void,
): object {
  const context = {
    requestId: 'queue-test',
    caller: { principalId: 'local', clientInstanceId: 'desktop' },
    signal: stop.signal,
    metadata: {},
  };
  type Parser = { parse(value: unknown): unknown };
  type Handler = (...args: unknown[]) => Promise<unknown>;
  function lookup(
    kind: 'queries' | 'instructions' | 'streams',
    name: string,
  ): {
    def: Record<string, Parser>;
    handle: Handler;
  } {
    return {
      def: (
        daemon.module.definitions[kind] as unknown as Record<
          string,
          Record<string, Parser>
        >
      )[name],
      handle: (
        daemon.module.handlers[kind] as unknown as Record<string, Handler>
      )[name],
    };
  }
  async function call(
    kind: 'instructions' | 'queries',
    name: string,
    params: unknown,
  ): Promise<unknown> {
    const { def, handle } = lookup(kind, name);
    const result = def.result.parse(
      await handle(
        def.params.parse(params),
        name === 'core.initiatedWork.queue.chat.force' && forceSignal
          ? { ...context, signal: forceSignal }
          : context,
      ),
    );
    if (
      name === 'core.initiatedWork.queue.resume' &&
      typeof params === 'object' &&
      params &&
      'answer' in params &&
      typeof params.answer === 'object' &&
      params.answer &&
      'status' in params.answer &&
      (params.answer.status === 'forced' ||
        params.answer.status === 'force_failed')
    )
      onForceAnswered?.();
    return result;
  }
  return {
    signal: stop.signal,
    manifest: {
      schemaRevisions: new Map(
        Object.entries(CORE_HOOK_QUEUE_SCHEMA_REVISIONS),
      ),
    },
    query: (name: string, params: unknown): Promise<unknown> =>
      call('queries', name, params),
    instruction: (name: string, params: unknown): Promise<unknown> =>
      call('instructions', name, params),
    async openStream(
      name: string,
      params: unknown,
      handlers: { onFrame(frame: unknown): void },
    ): Promise<{ close(): void }> {
      const { def, handle } = lookup('streams', name);
      await handle(def.params.parse(params), context, {
        emit(item: unknown) {
          const frame = { kind: 'item', item: def.item.parse(item) };
          queueMicrotask(() => handlers.onFrame(frame));
          return { epoch: 'e', sequence: 1 };
        },
        end: () => undefined,
      });
      return { close: (): void => stop.abort() };
    },
  };
}

export function holdHookQueueRead(queueId: string): {
  waiting: Promise<void>;
  repair(): Promise<void>;
} {
  const waiting = Promise.withResolvers<void>();
  const repaired = Promise.withResolvers<void>();
  let readable = false;
  const read = jest.spyOn(HookQueuePayloadStore.prototype, 'read');
  const healthy = read.getMockImplementation();
  if (!healthy) throw new Error('Missing hook queue reader');
  read.mockImplementation(async function (
    this: HookQueuePayloadStore,
    id,
    signal,
  ) {
    if (id !== queueId) return healthy.call(this, id, signal);
    if (!readable) {
      waiting.resolve();
      throw Object.assign(new Error('Read failed'), { code: 'EIO' });
    }
    repaired.resolve();
    return healthy.call(this, id, signal);
  });
  return {
    waiting: waiting.promise,
    repair(): Promise<void> {
      readable = true;
      return repaired.promise;
    },
  };
}
