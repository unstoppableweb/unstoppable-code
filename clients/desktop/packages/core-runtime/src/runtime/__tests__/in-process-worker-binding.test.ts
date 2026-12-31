import {
  WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
  WorkerCatalogCachePublishResultSchema,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_QUERY_DEFINITIONS,
  encodeCanopyError,
  type CanopyCallerDescriptor,
  type CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';
import {
  type ClaudeEntryIdentityLookup,
  type ClaudeIdentityPort,
  type PluginCopyIndex,
  type PluginCopyPlan,
  type PluginCopyPublisher,
  createMarketplaceCopyRetirementPort,
  planPluginCopyReplacement,
  publishCatalogRetiringCopies,
  readClaudeEntryIdentities,
  resolveClaudeEntryIdentity,
  retirePluginCopies,
} from '../../node/catalog/plugin-copy-retirement';
import {
  createPluginCacheStore,
  createWorkerCatalogCacheHandlers,
} from '../../node/catalog/plugin-cache-store';
import {
  pluginCacheRootDigest,
  projectPluginCacheHostPaths,
} from '../../node/catalog/plugin-cache-paths';
import { StorageOutcomeUnknownError } from '../../storage';
import { createCanopyDispatcher } from '../dispatcher';
import { createInProcessWorkerBinding } from '../in-process-worker-binding';
import { connectLocalWorkerBinding } from '../local-worker-binding-client';
import { CanopyOperationError, canopyDeadlineExceededError } from '../errors';
import type { CanopyDispatcherHandlerMap } from '../types';
import { serializingWorkerPair } from './serializing-worker-pair';

const pairs: ReturnType<typeof serializingWorkerPair>[] = [];
afterEach(() => {
  for (const pair of pairs.splice(0)) pair.client.close();
});

const caller: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'binding',
  authorityId: 'authority',
  interfaceKind: 'daemon',
  grants: ['worker.filesystem.read'],
};
const params = { scope: { workspaceId: 'workspace', worktreeId: 'worktree' } };
const roots = { roots: [] };
type Handler = CanopyDispatcherHandlerMap<
  typeof WORKER_QUERY_DEFINITIONS
>['worker.filesystem.roots.list'];
function build(
  grants = caller.grants,
  handler: Handler = () => roots,
): ReturnType<typeof createInProcessWorkerBinding> {
  const pair = serializingWorkerPair();
  pairs.push(pair);
  const definitions = {
    queries: WORKER_QUERY_DEFINITIONS,
    instructions: {},
    streams: {},
  };
  return createInProcessWorkerBinding({
    dispatcher: createCanopyDispatcher({
      profile: 'worker',
      definitions,
      handlers: {
        queries: {
          'worker.agent.usageLimits.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.agent.provider.list': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.agent.provider.platform.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.filesystem.roots.list': handler,
          'worker.filesystem.directory.list': () => ({ entries: [] }),
          'worker.filesystem.file.read': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.filesystem.search': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.filesystem.link.resolve': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.git.branch.list': () => ({
            branches: [],
            defaultBranch: null,
            defaultBranchSource: null,
          }),
          'worker.git.executable.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.git.remote.get': () => ({
            origin: { state: 'absent' as const },
          }),
          'worker.git.worktree.health.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.git.diff.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.operation.receipt.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.script.execution.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.script.execution.list': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.script.execution.groupMembers': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.pipeline.execution.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.pipeline.execution.list': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.codeGraph.buildQueue.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.codeGraph.status.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.codeGraph.query': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.codeGraph.snapshot.export': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.codeGraph.languages.validate': (): never => {
            throw new Error('Not exercised.');
          },
        },
        instructions: {},
        streams: {},
      },
    }),
    definitions,
    caller: { ...caller, grants },
    pair,
  });
}
const error = { payload: { kind: 'invalid_argument' } };
it('copies validated requests, metadata and results and fixes the worker caller', async () => {
  const metadata = { traceparent: 'trace' };
  const binding = build(caller.grants, (request, context) => {
    expect(request).toEqual(params);
    expect(request).not.toBe(params);
    expect(context.caller).toEqual(caller);
    expect(context.metadata).toEqual(metadata);
    expect(context.metadata).not.toBe(metadata);
    return roots;
  });
  const result = await binding.query('worker.filesystem.roots.list', params, {
    metadata,
  });
  expect(result).toEqual(roots);
  expect(result).not.toBe(roots);
});
it('answers a reply its connection refuses to send and keeps serving', async () => {
  const binding = build();
  const { server } = pairs[pairs.length - 1];
  // Refused before a byte was written, as a reply larger than the peer
  // reassembles is: only that call fails (CAN-5630).
  server.send.mockRejectedValueOnce(
    new CanopyOperationError({
      kind: 'resource_exhausted',
      message: 'Message too large.',
      retry: { kind: 'never' },
    }),
  );
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({
    payload: {
      kind: 'resource_exhausted',
      message: 'Message too large.',
      retry: { kind: 'never' },
    },
  });
  server.send.mockRejectedValueOnce(new Error('Not JSON-safe.'));
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({ payload: { kind: 'internal' } });
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).resolves.toEqual(roots);
});
it('fails only a request its connection refuses to send', async () => {
  const binding = build();
  const { client } = pairs[pairs.length - 1];
  client.send.mockRejectedValueOnce(
    new CanopyOperationError({
      kind: 'resource_exhausted',
      message: 'Message too large.',
      retry: { kind: 'never' },
    }),
  );
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).resolves.toEqual(roots);
});

it.each([
  new Date(),
  1n,
  (): undefined => undefined,
  undefined,
  { ...params, injected: (): undefined => undefined },
])('rejects non-contract parameters before serialization', async (invalid) => {
  await expect(
    build().query('worker.filesystem.roots.list', invalid),
  ).rejects.toMatchObject(error);
});
it('preserves grants and declared errors and strips private causes', async () => {
  await expect(
    build([]).query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  const binding = build(caller.grants, () => {
    throw new CanopyOperationError(
      { kind: 'not_found', message: 'Missing', retry: { kind: 'never' } },
      new Error('private'),
    );
  });
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({
    payload: { kind: 'not_found' },
    runtimeCause: undefined,
  });
});
it('preserves deadline and cancellation admission', async () => {
  const handler = jest.fn(() => roots);
  const binding = build(caller.grants, handler);
  await expect(
    binding.query('worker.filesystem.roots.list', params, {
      metadata: { deadlineAt: '2000-01-01T00:00:00Z' },
    }),
  ).rejects.toMatchObject({ payload: { kind: 'deadline_exceeded' } });
  const controller = new AbortController();
  controller.abort();
  await expect(
    binding.query('worker.filesystem.roots.list', params, {
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
  expect(handler).not.toHaveBeenCalled();
});
it('fails closed for names the binding does not declare under that kind', async () => {
  const binding = build();
  for (const name of ['worker.example.write', 'worker.filesystem.roots.list'])
    await expect(binding.instruction(name, params)).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
  for (const name of ['worker.example.events', 'worker.filesystem.roots.list'])
    await expect(binding.openStream(name, params)).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
  expect(pairs[pairs.length - 1].client.send).not.toHaveBeenCalled();
});

it('correlates concurrent responses delivered in reverse order', async () => {
  const releases = new Map<string, () => void>();
  const binding = build(
    caller.grants,
    (request) =>
      new Promise((resolve) => {
        const id = request.scope.workspaceId ?? 'none';
        releases.set(id, () =>
          resolve({ roots: [{ fileRootId: id, name: id, kind: 'git-repo' }] }),
        );
      }),
  );
  const first = binding.query('worker.filesystem.roots.list', {
    scope: { workspaceId: 'first' },
  });
  const second = binding.query('worker.filesystem.roots.list', {
    scope: { workspaceId: 'second' },
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(releases.size).toBe(2);
  releases.get('second')?.();
  expect(await second).toMatchObject({ roots: [{ fileRootId: 'second' }] });
  releases.get('first')?.();
  expect(await first).toMatchObject({ roots: [{ fileRootId: 'first' }] });
});

it('consumes a cancelled query late reply without closing its siblings', async () => {
  let release = (): void => undefined;
  const binding = build(caller.grants, (request) =>
    request.scope.workspaceId === 'slow'
      ? new Promise((resolve) => {
          release = (): void => resolve(roots);
        })
      : roots,
  );
  const controller = new AbortController();
  const slow = binding.query(
    'worker.filesystem.roots.list',
    { scope: { workspaceId: 'slow' } },
    { signal: controller.signal },
  );
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await expect(slow).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
  release();
  expect(await binding.query('worker.filesystem.roots.list', params)).toEqual(
    roots,
  );
});

it('bounds unreplied requests and rejects them all when the binding closes', async () => {
  const binding = build(caller.grants, () => new Promise(() => undefined));
  const requests = Array.from({ length: 128 }, () =>
    binding
      .query('worker.filesystem.roots.list', params)
      .catch((error: unknown) => error),
  );
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
  binding.close();
  for (const result of await Promise.all(requests))
    expect(result).toMatchObject({ payload: { kind: 'unavailable' } });
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
});

it('uses the normalized response value at the binding boundary', async () => {
  const binding = build();
  const pair = pairs[pairs.length - 1];
  const send = pair.server.send.getMockImplementation();
  pair.server.send.mockImplementation(async (message) => {
    if (!send) throw new Error('Missing serializing sender');
    await send({
      ...message,
      result: {
        roots: [
          {
            fileRootId: 'root',
            name: 'repo',
            kind: 'git-repo',
            hostPath: '/private/repo',
            absolutePath: '/private/repo',
          },
        ],
      },
    });
  });
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).resolves.toEqual({
    roots: [{ fileRootId: 'root', name: 'repo', kind: 'git-repo' }],
  });
});

it('admits a replacement after a reply arrives while its send is backpressured', async () => {
  const releases: Array<() => void> = [];
  const binding = build(caller.grants, (request) =>
    request.scope.workspaceId === 'replacement'
      ? roots
      : new Promise((resolve) => {
          releases.push(() => resolve(roots));
        }),
  );
  const pair = pairs[pairs.length - 1];
  const send = pair.server.send.getMockImplementation();
  let releaseSend = (): void => undefined;
  const blockedSend = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  pair.server.send.mockImplementation(async (message) => {
    if (!send) throw new Error('Missing serializing sender');
    await send(message);
    if ('id' in message && message.id === 'worker-request-1') await blockedSend;
  });
  const requests = Array.from({ length: 128 }, () =>
    binding
      .query('worker.filesystem.roots.list', params)
      .catch((error: unknown) => error),
  );
  try {
    await new Promise((resolve) => setImmediate(resolve));
    expect(releases).toHaveLength(128);
    releases[0]();
    expect(await requests[0]).toEqual(roots);
    await expect(
      binding.query('worker.filesystem.roots.list', {
        scope: { workspaceId: 'replacement' },
      }),
    ).resolves.toEqual(roots);
    releases[1]();
    expect(await requests[1]).toEqual(roots);
  } finally {
    releaseSend();
    for (const release of releases) release();
    binding.close();
    await Promise.all(requests);
  }
});

it('validates response envelopes and never exports handler exception causes', async () => {
  const binding = build(caller.grants, () => {
    throw new Error('private exception');
  });
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({
    payload: { kind: 'internal', message: 'The operation failed.' },
    runtimeCause: undefined,
  });
  const pair = pairs[pairs.length - 1];
  const send = pair.server.send.getMockImplementation();
  pair.server.send.mockImplementation(async (message) => {
    if (!send) throw new Error('Missing serializing sender');
    await send(
      'error' in message
        ? {
            jsonrpc: '2.0',
            id: message.id ?? 'missing',
            result: { roots: 'malformed' },
          }
        : message,
    );
  });
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({
    payload: {
      kind: 'internal',
      message: 'The operation returned an invalid result.',
    },
  });
});

it.each(['client', 'server'])(
  'bounds delivered but undrained %s sends',
  async (side) => {
    const binding = build();
    const pair = pairs[pairs.length - 1];
    const connection = side === 'client' ? pair.client : pair.server;
    const send = connection.send.getMockImplementation();
    const releases: Array<() => void> = [];
    let undrained = 0;
    connection.signal.addEventListener(
      'abort',
      () => {
        for (const release of releases) release();
      },
      { once: true },
    );
    connection.send.mockImplementation(async (message) => {
      if (!send) throw new Error('Missing serializing sender');
      await send(message);
      undrained += 1;
      try {
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
      } finally {
        undrained -= 1;
      }
    });
    try {
      for (let index = 0; index < 128; index += 1)
        expect(
          await binding.query('worker.filesystem.roots.list', params),
        ).toEqual(roots);
      await new Promise((resolve) => setImmediate(resolve));
      expect(undrained).toBe(128);
      let completed = false;
      const replacement = binding
        .query('worker.filesystem.roots.list', params)
        .then((value) => {
          completed = true;
          return value;
        })
        .catch((error: unknown) => error);
      await new Promise((resolve) => setImmediate(resolve));
      expect(connection.send).toHaveBeenCalledTimes(128);
      if (side === 'client') {
        expect(await replacement).toMatchObject({
          payload: { kind: 'resource_exhausted' },
        });
        releases[0]();
        await new Promise((resolve) => setImmediate(resolve));
        expect(
          await binding.query('worker.filesystem.roots.list', params),
        ).toEqual(roots);
      } else {
        expect(completed).toBe(false);
        releases[0]();
        expect(await replacement).toEqual(roots);
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(undrained).toBe(128);
      const queued =
        side === 'server'
          ? Array.from({ length: 128 }, () =>
              binding
                .query('worker.filesystem.roots.list', params)
                .catch((error: unknown) => error),
            )
          : [];
      await new Promise((resolve) => setImmediate(resolve));
      expect(connection.send).toHaveBeenCalledTimes(129);
      await expect(
        binding.query('worker.filesystem.roots.list', params),
      ).rejects.toMatchObject({ payload: { kind: 'resource_exhausted' } });
      binding.close();
      for (const value of await Promise.all(queued))
        expect(value).toMatchObject({ payload: { kind: 'unavailable' } });
      await new Promise((resolve) => setImmediate(resolve));
      expect(undrained).toBe(0);
    } finally {
      binding.close();
      for (const release of releases) release();
    }
  },
);

it('fails the query and binding when a client send rejects', async () => {
  const binding = build();
  pairs[pairs.length - 1].client.send.mockRejectedValue(
    new Error('Transport failed'),
  );
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
  await expect(
    binding.query('worker.filesystem.roots.list', params),
  ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
});

it.each([
  new Date(),
  1n,
  undefined,
  (): undefined => undefined,
  { fn: (): undefined => undefined },
])(
  'the host adapter rejects non-serializable envelope bodies',
  async (result) => {
    const pair = serializingWorkerPair();
    pairs.push(pair);
    await expect(
      pair.server.send({ jsonrpc: '2.0', id: 'unsafe', result }),
    ).rejects.toThrow();
  },
);

/**
 * A core-end connection the test answers by hand: nothing runs a handler, so
 * only what the worker says (or its exit) can settle a call (CAN-4730 E2-G).
 */
function handAnsweredConnection(): {
  connection: Parameters<typeof connectLocalWorkerBinding>[0]['connection'];
  sent: CanopyJsonRpcMessage[];
  deliver(message: CanopyJsonRpcMessage): void;
} {
  const sent: CanopyJsonRpcMessage[] = [];
  const inbox: CanopyJsonRpcMessage[] = [];
  const waiting: Array<{
    resolve(message: CanopyJsonRpcMessage): void;
    reject(error: Error): void;
  }> = [];
  const lifetime = new AbortController();
  lifetime.signal.addEventListener('abort', () => {
    for (const waiter of waiting.splice(0))
      waiter.reject(new Error('The connection closed.'));
  });
  return {
    sent,
    deliver: (message): void => {
      const waiter = waiting.shift();
      if (waiter) waiter.resolve(message);
      else inbox.push(message);
    },
    connection: {
      signal: lifetime.signal,
      send: (message): Promise<void> => {
        sent.push(message);
        return Promise.resolve();
      },
      receive: (): Promise<CanopyJsonRpcMessage> => {
        const next = inbox.shift();
        if (next) return Promise.resolve(next);
        return new Promise((resolve, reject) => {
          waiting.push({ resolve, reject });
        });
      },
      close: (): void => lifetime.abort(),
    },
  };
}

describe('settling a keyed instruction whose binding stops (CAN-4730 E2-G)', () => {
  const writer: CanopyCallerDescriptor = {
    ...caller,
    grants: ['worker.filesystem.write'],
  };
  const definitions = {
    queries: {},
    instructions: WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
    streams: {},
  };
  const remove = {
    scope: params.scope,
    fileRootId: 'root',
    relativePath: 'a.txt',
    expectedVersion: null,
    recursive: false,
    disposition: 'permanent',
    _meta: { idempotencyKey: 'delete-1' },
  };
  const turns = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };

  /** Sends a keyed delete; `settled` flips once the binding counts it settled. */
  function sendDelete(workerExited?: Promise<unknown>): {
    hand: ReturnType<typeof handAnsweredConnection>;
    client: ReturnType<typeof connectLocalWorkerBinding>;
    state: { settled: boolean };
  } {
    const hand = handAnsweredConnection();
    const client = connectLocalWorkerBinding({
      definitions,
      caller: writer,
      connection: hand.connection,
      ...(workerExited && { workerExited }),
    });
    const state = { settled: false };
    void client.forwarders.instructions['worker.filesystem.entry.delete'](
      remove,
      {
        metadata: { idempotencyKey: 'delete-1' },
        signal: new AbortController().signal,
        workerSettlement: (settled) => {
          void settled.then(() => {
            state.settled = true;
          });
        },
      },
    ).catch(() => undefined);
    return { hand, client, state };
  }

  it('counts nothing settled when the binding stops without an exit to wait for', async () => {
    const { client, state, hand } = sendDelete();
    await turns();
    expect(hand.sent).toMatchObject([
      { method: 'worker.filesystem.entry.delete' },
    ]);
    client.close();
    await turns();
    expect(state.settled).toBe(false);
  });

  it("counts a stopped binding's instruction settled only once the worker has exited", async () => {
    let exit: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    const { client, state, hand } = sendDelete(exited);
    await turns();
    expect(hand.sent).toMatchObject([
      { method: 'worker.filesystem.entry.delete' },
    ]);
    client.close();
    await turns();
    expect(state.settled).toBe(false);
    exit();
    await turns();
    expect(state.settled).toBe(true);
  });
  it.each([
    ['killed by a signal', { kind: 'crashed', code: null, signal: 'SIGKILL' }],
    ['exiting non-zero', { kind: 'exited', code: 1, signal: null }],
  ])(
    "counts a stopped binding's instruction settled once the worker crashes mid-handler, %s",
    async (_how, outcome) => {
      let exit: (value: unknown) => void = () => undefined;
      const exited = new Promise<unknown>((resolve) => {
        exit = resolve;
      });
      const { client, state, hand } = sendDelete(exited);
      await turns();
      expect(hand.sent).toMatchObject([
        { method: 'worker.filesystem.entry.delete' },
      ]);
      client.close();
      await turns();
      expect(state.settled).toBe(false);
      // The process outcome never rejects: a crash resolves it too.
      exit({ ...outcome, output: 'complete' });
      await turns();
      expect(state.settled).toBe(true);
    },
  );
});

describe('a held worker reply for a serialized write (CAN-9221)', () => {
  const writer: CanopyCallerDescriptor = {
    ...caller,
    grants: ['worker.git.worktree.write'],
  };
  const definitions = {
    queries: {},
    instructions: WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS,
    streams: {},
  };
  // Worktree add carries no idempotency key, as every serialized Git write.
  const add = { scope: params.scope, branch: 'topic' };
  const turns = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };

  /** Sends an unkeyed add; `settled` flips once the binding counts it settled. */
  function send(
    options: {
      readonly hold?: boolean;
      readonly deadlineMs?: number;
      readonly workerExited?: Promise<unknown>;
      readonly refuseSend?: 'transport' | 'other';
    } = {},
  ): {
    hand: ReturnType<typeof handAnsweredConnection>;
    client: ReturnType<typeof connectLocalWorkerBinding>;
    state: { settled: boolean; error?: unknown };
  } {
    const hand = handAnsweredConnection();
    const client = connectLocalWorkerBinding({
      definitions,
      caller: writer,
      // The send fails with the connection still open: the transport's own
      // refusal before writing a byte, or any other failure.
      connection: options.refuseSend
        ? {
            ...hand.connection,
            send: (): Promise<void> =>
              Promise.reject(
                options.refuseSend === 'transport'
                  ? // core-transport's CanopyTransportError, which this package may not import.
                    Object.assign(new Error('Too large to send.'), {
                      name: 'CanopyTransportError',
                      payload: {
                        kind: 'invalid_argument',
                        message: 'Too large to send.',
                        retry: { kind: 'never' },
                      },
                    })
                  : new Error('The pipe broke mid-write.'),
              ),
          }
        : hand.connection,
      ...(options.workerExited && { workerExited: options.workerExited }),
    });
    const state: { settled: boolean; error?: unknown } = { settled: false };
    void client.forwarders.instructions['worker.git.worktree.add'](add, {
      metadata:
        options.deadlineMs === undefined
          ? {}
          : {
              deadlineAt: new Date(
                Date.now() + options.deadlineMs,
              ).toISOString(),
            },
      signal: new AbortController().signal,
      ...(options.hold ? { holdWorkerReply: true } : {}),
      workerSettlement: (settled) => {
        void settled.then(() => {
          state.settled = true;
        });
      },
    }).catch((error: unknown) => {
      state.error = error;
    });
    return { hand, client, state };
  }

  it("rejects the caller at its deadline but sends the worker neither the deadline nor a cancel, and settles only on the worker's reply", async () => {
    const { hand, state } = send({ hold: true, deadlineMs: 30 });
    await turns();
    const [request] = hand.sent;
    expect(request).toMatchObject({ method: 'worker.git.worktree.add' });
    expect(JSON.stringify(request)).not.toContain('deadlineAt');
    await new Promise((resolve) => setTimeout(resolve, 60));
    await turns();
    expect(state.error).toMatchObject({
      payload: { kind: 'deadline_exceeded' },
    });
    expect(hand.sent).toHaveLength(1);
    expect(state.settled).toBe(false);
    // The worker answers only once its handler has settled.
    hand.deliver({
      jsonrpc: '2.0',
      id: (request as { id: string }).id,
      error: encodeCanopyError(canopyDeadlineExceededError()),
    });
    await turns();
    expect(state.settled).toBe(true);
  });

  it("still cancels an unheld call at the worker and counts the worker's early error reply settled", async () => {
    const { hand, state } = send({ deadlineMs: 30 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await turns();
    expect(hand.sent).toHaveLength(2);
    const [request] = hand.sent;
    hand.deliver({
      jsonrpc: '2.0',
      id: (request as { id: string }).id,
      error: encodeCanopyError(canopyDeadlineExceededError()),
    });
    await turns();
    expect(state.settled).toBe(true);
  });

  it('settles a held call at once when the transport refuses its request before sending it, and the binding stays open', async () => {
    const { client, state } = send({ hold: true, refuseSend: 'transport' });
    await turns();
    expect(state.error).toBeInstanceOf(CanopyOperationError);
    expect(state.settled).toBe(true);
    expect(client.signal.aborted).toBe(false);
  });

  it('keeps a held call held when a send fails in any other way, which may have written part of it', async () => {
    const { client, state } = send({ hold: true, refuseSend: 'other' });
    await turns();
    expect(state.error).toBeInstanceOf(CanopyOperationError);
    expect(state.settled).toBe(false);
    expect(client.signal.aborted).toBe(false);
  });

  it('keeps a held call unsettled when an in-process binding stops, which has no worker exit to wait for', async () => {
    const { client, state } = send({ hold: true });
    await turns();
    client.close();
    await turns();
    expect(state.settled).toBe(false);
  });

  it("settles a held call on a supervised worker's binding stop only once the worker has exited", async () => {
    let exit: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    const { client, state } = send({ hold: true, workerExited: exited });
    await turns();
    client.close();
    await turns();
    expect(state.settled).toBe(false);
    exit();
    await turns();
    expect(state.settled).toBe(true);
  });
});

describe('a drained query whose in-process binding stops (CAN-9912)', () => {
  const turns = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };

  it('counts the branch list settled only once its worker handler has drained', async () => {
    const pair = serializingWorkerPair();
    pairs.push(pair);
    const definitions = {
      queries: {
        'worker.git.branch.list':
          WORKER_QUERY_DEFINITIONS['worker.git.branch.list'],
      },
      instructions: {},
      streams: {},
    };
    const started = Promise.withResolvers<void>();
    const drain = Promise.withResolvers<void>();
    let drained = false;
    const binding = createInProcessWorkerBinding({
      dispatcher: createCanopyDispatcher({
        profile: 'worker',
        definitions,
        handlers: {
          queries: {
            // A write past its last abort check: it ignores the cancel.
            'worker.git.branch.list': async () => {
              started.resolve();
              await drain.promise;
              drained = true;
              return {
                branches: [],
                defaultBranch: null,
                defaultBranchSource: null,
              };
            },
          },
          instructions: {},
          streams: {},
        },
        drainOnAbort: new Set(['worker.git.branch.list']),
      }),
      definitions,
      caller: { ...caller, grants: ['worker.git.read'] },
      pair,
    });
    let settled = false;
    const call = binding.forwarders.queries['worker.git.branch.list'](
      {
        scope: { workspaceId: 'workspace' },
        repository: { kind: 'reference' },
      },
      {
        metadata: {},
        signal: new AbortController().signal,
        workerSettlement: (worker) => {
          void worker.then(() => {
            settled = true;
          });
        },
      },
    ).catch((error: unknown) => error);
    await started.promise;
    binding.close();
    await turns();
    await expect(call).resolves.toBeInstanceOf(CanopyOperationError);
    expect(settled).toBe(false);
    drain.resolve();
    await turns();
    expect(drained).toBe(true);
    expect(settled).toBe(true);
  });
});

describe('CAN-9911 plugin copy retirement', () => {
  const sourceUrl = 'https://example.org/repo';
  const binding = (
    cachePath: string,
    marketplaceEntryName?: string,
  ): PluginCopyIndex['entries'][string] => ({
    cachePath,
    sourceUrl,
    cachedAt: '2026-01-01',
    ...(marketplaceEntryName === undefined
      ? {}
      : {
          provenance: {
            sourceUrl,
            marketplaceEntryName,
            installedAt: '2026-01-01',
          },
        }),
  });
  const row = {
    id: 'a',
    providerStatus: { claude: { marketplaceName: 'alias' } },
    plugins: [
      {
        name: 'installed',
        cachePath: '/data/old',
        facets: {
          claude: {
            name: 'installed',
            cachePath: '/data/facet',
            provenance: { marketplaceEntryName: 'b/c' },
          },
        },
      },
    ],
  };
  const lookup = (complete = true): Promise<ClaudeEntryIdentityLookup> =>
    readClaudeEntryIdentities(
      {
        readRegistry: () => Promise.resolve({ complete, ids: ['alias'] }),
        readManifest: () =>
          Promise.resolve({
            plugins: [{ name: 'legacy', source: sourceUrl }],
          }),
        parseSource: (source) =>
          source === sourceUrl ? { sourceUrl, pinned: 'invalid' } : undefined,
        taintEvidence: jest.fn(),
      },
      [
        row,
        {
          id: 'a/b',
          plugins: [
            {
              name: 'c',
              facets: {
                claude: {
                  name: 'c',
                  provenance: { marketplaceEntryName: 'c' },
                },
              },
            },
          ],
        },
      ],
    );
  const index = {
    version: 1 as const,
    entries: {
      'a/b/c': binding('/data/collision'),
      'a/legacy': binding('/data/legacy'),
      'a/detached': binding('/data/detached', 'detached'),
      'aa/other': binding('/data/other', 'other'),
    },
    shared: { reviewed: { refused: true } },
  };

  it('resolves aliases and literal tuples without claiming ambiguous joined keys or reassigning by URL', async () => {
    const ids = await lookup();
    expect(ids.entries).toContainEqual({
      marketplaceId: 'a',
      entryName: 'legacy',
      sourceUrl,
      pinned: 'invalid',
    });
    const input = { entryName: 'b/c', requestedName: 'legacy' };
    expect(resolveClaudeEntryIdentity(ids, 'a', input, index)).toEqual({
      entryName: 'b/c',
      bindingOwned: false,
    });
    expect(
      resolveClaudeEntryIdentity(ids, 'a', { requestedName: 'literal' }, index),
    ).toEqual({ entryName: 'literal', bindingOwned: true });
    const recorded = {
      ...index,
      entries: { 'a/b/c': binding('/data/collision', 'b/c') },
    };
    expect(
      resolveClaudeEntryIdentity(ids, 'a', input, recorded)?.bindingOwned,
    ).toBe(true);
    expect(
      resolveClaudeEntryIdentity(ids, 'a/b', { entryName: 'c' }, recorded)
        ?.bindingOwned,
    ).toBe(false);
  });

  it('unbinds only owned slots on Claude removal, retaining other providers and shared refusal evidence', async () => {
    const port = createMarketplaceCopyRetirementPort({
      identities: await lookup(),
      readIndex: () => Promise.resolve(index),
      platform: 'linux',
    });
    const plan = await port.plan({ marketplace: row, rowDeleted: false });
    expect(plan?.index.entries).toEqual({
      'a/b/c': index.entries['a/b/c'],
      'aa/other': index.entries['aa/other'],
    });
    expect(plan?.index.shared).toEqual(index.shared);
    expect(plan?.retiring).toEqual([
      '/data/old',
      '/data/facet',
      '/data/legacy',
      '/data/detached',
    ]);
    expect(plan?.unbound).toBe(true);
    expect(Object.keys(index.entries)).toHaveLength(4);
    expect(
      await port.plan({
        marketplace: { id: 'absent', plugins: [] },
        rowDeleted: true,
      }),
    ).toBeNull();
  });

  it('keeps unresolved legacy copies even under win32 case, separator and dot aliases', async () => {
    const port = createMarketplaceCopyRetirementPort({
      identities: await lookup(false),
      platform: 'win32',
      readIndex: () =>
        Promise.resolve<PluginCopyIndex>({
          ...index,
          entries: {
            'a/legacy': binding('C:\\Cache\\Old'),
            'a/known': binding('C:\\Cache\\New', 'known'),
          },
        }),
    });
    const plan = await port.plan({
      marketplace: {
        id: 'a',
        plugins: [{ name: 'legacy', cachePath: 'c:/cache/x/../OLD' }],
      },
      rowDeleted: true,
    });
    expect(plan?.retiring).toEqual(['C:\\Cache\\New']);
    expect(plan?.index.entries).toEqual({
      'a/legacy': binding('C:\\Cache\\Old'),
    });
  });

  it('defers legacy unbinding if a registered manifest is unreadable or has multiple catalog owners', async () => {
    const taintEvidence = jest.fn();
    const registry: ClaudeIdentityPort = {
      readRegistry: () => Promise.resolve({ ids: ['alias'], complete: true }),
      readManifest: () => Promise.reject(new Error('unreadable')),
      parseSource: () => undefined,
      taintEvidence,
    };
    expect(
      (await readClaudeEntryIdentities(registry, [row])).legacyOwnershipKnown,
    ).toBe(false);
    expect(taintEvidence).toHaveBeenCalledTimes(1);
    expect(
      (
        await readClaudeEntryIdentities(
          { ...registry, readManifest: () => Promise.resolve({ plugins: [] }) },
          [row, { id: 'alias', plugins: [] }],
        )
      ).legacyOwnershipKnown,
    ).toBe(false);
  });

  it('replaces only the updated entry, keeps the new copy and excludes unmanaged prior paths', async () => {
    const plan = planPluginCopyReplacement({
      index,
      identities: await lookup(),
      marketplaceId: 'a',
      entryName: 'legacy',
      replacement: binding('/data/new', 'legacy'),
      currentPlugin: {
        name: 'installed',
        cachePath: '/outside',
        facets: { claude: { cachePath: '/data/facet' } },
      },
      isManagedCopy: (path) => path.startsWith('/data/'),
      platform: 'linux',
    });
    expect(plan.index.entries).toEqual({
      ...index.entries,
      'a/legacy': binding('/data/new', 'legacy'),
    });
    expect(plan.retiring).toEqual(['/data/legacy', '/data/facet']);
    expect(plan.unbound).toBe(false);
    const replay = planPluginCopyReplacement({
      index: plan.index,
      identities: await lookup(),
      marketplaceId: 'a',
      entryName: 'legacy',
      replacement: binding('/data/new', 'legacy'),
      currentPlugin: { name: 'installed', cachePath: '/data/new' },
      isManagedCopy: () => true,
      platform: 'linux',
    });
    expect(replay.index).toEqual(plan.index);
    expect(replay.retiring).toEqual([]);
  });

  const expected = { instance: 'run', revision: 0, digest: 'a'.repeat(64) };
  const catalog = { version: 2, lastRefreshed: '2026-01-02', marketplaces: [] };
  function writer(
    fail?: (document: string) => void,
    afterIndex?: (token: Promise<typeof expected>) => void,
  ): {
    writes: string[];
    store: PluginCopyPublisher;
  } {
    const writes: string[] = [];
    const roots = { data: '/data' };
    const cache = createPluginCacheStore({
      instance: expected.instance,
      roots,
      onPublished: (document) => {
        if (document === 'plugin_cache_index') afterIndex?.(cache.token());
      },
      port: {
        catalogIsLegacy: () => Promise.resolve(false),
        digest: () => Promise.resolve(expected.digest),
        normalizeIndex: (input) => input,
        normalizeCatalog: (input) => Promise.resolve(input),
        install: (document) => {
          writes.push(document);
          fail?.(document);
        },
      },
    });
    const handlers = createWorkerCatalogCacheHandlers({ store: cache });
    const definitions = {
      queries: {},
      instructions: WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
      streams: {},
    };
    const pair = serializingWorkerPair();
    pairs.push(pair);
    const client = createInProcessWorkerBinding({
      pair,
      definitions,
      caller: { ...caller, grants: ['worker.catalog.cache.write'] },
      dispatcher: createCanopyDispatcher({
        profile: 'worker',
        definitions,
        handlers: { queries: {}, instructions: handlers, streams: {} },
      }),
    });
    const send = async (
      name: string,
      request: {
        expected: typeof expected;
        catalog?: unknown;
        index?: unknown;
      },
    ): ReturnType<PluginCopyPublisher['publishPair']> => {
      const result = await client.instruction(name, {
        expected: request.expected,
        catalog: request.catalog,
        ...(request.index === undefined
          ? {}
          : {
              index: projectPluginCacheHostPaths(request.index, { roots })
                .document,
            }),
        roots: { data: pluginCacheRootDigest(roots.data) },
        _meta: { idempotencyKey: 'remove' },
      });
      return WorkerCatalogCachePublishResultSchema.parse(result);
    };
    return {
      writes,
      store: {
        publish: (request: Parameters<typeof send>[1]) =>
          send('worker.catalog.cache.publish', request),
        publishPair: (request: Parameters<typeof send>[1]) =>
          send('worker.catalog.cache.publishPair', request),
      },
    };
  }

  async function removal(unbind = true): Promise<PluginCopyPlan> {
    const port = createMarketplaceCopyRetirementPort({
      identities: await lookup(),
      readIndex: () =>
        Promise.resolve<PluginCopyIndex>(
          unbind ? index : { version: 1, entries: {} },
        ),
      platform: 'linux',
    });
    const plan = await port.plan({ marketplace: row, rowDeleted: true });
    if (!plan) throw new Error('Missing copy retirement');
    return plan;
  }

  it('publishes the removal through the T03 worker once across same-key replay', async () => {
    const { store, writes } = writer();
    const plan = await removal();
    const publish = (): ReturnType<typeof publishCatalogRetiringCopies> =>
      publishCatalogRetiringCopies(store, { plan, catalog, expected });
    const result = await publish();
    expect(result.token.revision).toBe(2);
    expect(await publish()).toEqual(result);
    expect(writes).toEqual(['plugin_cache_index', 'plugins_cache']);
  });

  it('can publish against a token requested between the two installs of a retirement', async () => {
    const observation = Promise.withResolvers<typeof expected>();
    const { store, writes } = writer(undefined, observation.resolve);
    const result = await publishCatalogRetiringCopies(store, {
      plan: await removal(),
      catalog,
      expected,
    });
    const token = await observation.promise;
    expect(token).toEqual(result.token);
    await expect(
      store.publish({ form: 'host', catalog, expected: token }),
    ).resolves.toMatchObject({ token: { revision: 3 } });
    expect(writes).toEqual([
      'plugin_cache_index',
      'plugins_cache',
      'plugins_cache',
    ]);
  });

  it('retains the partial pair outcome on replay and never retries a failed catalog leg', async () => {
    const { store, writes } = writer((doc) => {
      if (doc === 'plugins_cache') throw new Error('disk full');
    });
    const plan = await removal(false);
    for (let i = 0; i < 2; i++)
      await expect(
        publishCatalogRetiringCopies(store, { plan, catalog, expected }),
      ).rejects.toMatchObject({
        payload: {
          code: 'worker.catalog.cache.writeFailed',
          details: {
            token: { revision: 1 },
            outcomes: [
              { document: 'plugin_cache_index', state: 'durable' },
              { document: 'plugins_cache', state: 'not_installed' },
            ],
          },
        },
      });
    expect(writes).toEqual(['plugin_cache_index', 'plugins_cache']);
  });

  it.each([true, false])(
    'only permits catalog-only fallback for a retirement without a changed binding (unbind %s)',
    async (unbind) => {
      const { store, writes } = writer((doc) => {
        if (doc === 'plugin_cache_index') throw new Error('disk full');
      });
      const plan = await removal(unbind);
      const attempt = publishCatalogRetiringCopies(store, {
        plan,
        catalog,
        expected,
      });
      if (unbind) {
        await expect(attempt).rejects.toMatchObject({
          payload: { code: 'worker.catalog.cache.writeFailed' },
        });
        expect(writes).toEqual(['plugin_cache_index']);
      } else {
        await expect(attempt).resolves.toMatchObject({
          token: { revision: 1 },
          outcomes: [
            { document: 'plugin_cache_index', state: 'not_installed' },
            { document: 'plugins_cache', state: 'durable' },
          ],
        });
        expect(writes).toEqual(['plugin_cache_index', 'plugins_cache']);
      }
    },
  );

  it('uses the post-install fence for an uncertain retirement but refuses a stale observation', async () => {
    const { store, writes } = writer((doc) => {
      if (doc === 'plugin_cache_index')
        throw new StorageOutcomeUnknownError('directory_flush', undefined);
    });
    const plan = await removal(false);
    await expect(
      publishCatalogRetiringCopies(store, { plan, catalog, expected }),
    ).resolves.toMatchObject({
      token: { revision: 2 },
      outcomes: [
        { document: 'plugin_cache_index', state: 'installed_uncertain' },
        { document: 'plugins_cache', state: 'durable' },
      ],
    });
    const other = writer();
    await expect(
      publishCatalogRetiringCopies(other.store, {
        plan,
        catalog,
        expected: { ...expected, revision: 1 },
      }),
    ).rejects.toMatchObject({
      payload: { code: 'worker.catalog.cache.stale' },
    });
    expect(other.writes).toEqual([]);
    expect(writes).toEqual(['plugin_cache_index', 'plugins_cache']);
  });

  it('preserves unknown grace periods and restarts grace only for a newly retired copy', () => {
    const retired = [
      { cachePath: '/data/old', retiredAt: '2020-01-01' },
      { cachePath: '/data/unknown', retiredAt: 'unknown' },
      { cachePath: '/data/./unknown', retiredAt: '2026-01-01' },
      { cachePath: '/data/other', retiredAt: '2025-01-01' },
      { cachePath: '/data/other/', retiredAt: '2024-01-01' },
    ];
    const next = retirePluginCopies(
      { ...index, retired },
      ['/data/old'],
      'linux',
    );
    expect(next.retired?.[0]?.cachePath).toBe('/data/old');
    expect(Date.parse(next.retired?.[0]?.retiredAt ?? '')).toBeGreaterThan(
      Date.parse('2020-01-01'),
    );
    expect(next.retired?.slice(1)).toEqual([retired[1], retired[3]]);
  });

  it('refuses to bind a replacement under a different recorded entry', async () => {
    const identities = await lookup();
    expect(() =>
      planPluginCopyReplacement({
        index,
        identities,
        marketplaceId: 'a',
        entryName: 'legacy',
        replacement: binding('/data/new', 'different'),
        platform: 'linux',
        isManagedCopy: () => true,
      }),
    ).toThrow();
  });
});
