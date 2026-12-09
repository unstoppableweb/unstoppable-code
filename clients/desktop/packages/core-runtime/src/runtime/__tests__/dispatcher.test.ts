import {
  CanopyJsonRpcMessageSchema,
  CANOPY_QUERY_DEFINITIONS,
  CANOPY_INSTRUCTION_DEFINITIONS,
  WORKER_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyInstructionHandlerMap,
  type CanopyQueryHandlerMap,
  type CanopyQueryParams,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError, createCanopyDispatcher } from '../dispatcher';
import type { CanopyHandlerContext } from '../types';
import type { CanopyDispatcher } from '../types';
import {
  boundedRecord,
  CanopyErrorPayloadSchema,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  canopyJsonValueSchemaWithin,
  type CanopySchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  CODE_GRAPH_SNAPSHOT_MAX_BYTES_MARKER,
  codeGraphSnapshotJsonWithin,
  defineCanopyStreamRegistry,
  WORKER_CODE_GRAPH_SNAPSHOT_MAX_BYTES,
  WORKER_GIT_PATHS_MAX_ITEMS,
  WORKER_TERMINAL_RECORD_MAX_TERMINALS,
  WorkerCodeGraphSnapshotImportParamsSchema,
  WorkerGitCommitParamsSchema,
  WorkerPipelineLaunchSnapshotSchema,
  WorkerTerminalRecordApplyParamsSchema,
} from '@canopy/protocol/canopy-core';
import {
  ARRAY_BOUNDS_MAX_DEPTH,
  ARRAY_BOUNDS_MAX_NODES,
  UNDECLARED_ARRAY_MAX_ITEMS,
  UNDECLARED_RECORD_MAX_ENTRIES,
  refuseUnboundedArrays,
} from '../array-bounds';
import * as canopyCore from '@canopy/protocol/canopy-core';

const caller: CanopyCallerDescriptor = {
  principalId: 'test-user',
  clientInstanceId: 'test-client',
  authorityId: 'test-authority',
  interfaceKind: 'test',
  grants: ['worker.filesystem.read'],
};

const rootsResult = {
  roots: [
    {
      fileRootId: 'repo-1',
      name: 'Repository',
      kind: 'git-repo' as const,
    },
  ],
};

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type WorkerQueryHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  | 'worker.agent.provider.list'
  | 'worker.agent.provider.platform.get'
  | 'worker.agent.usageLimits.get'
  | 'worker.filesystem.roots.list'
  | 'worker.filesystem.directory.list'
  | 'worker.filesystem.file.read'
  | 'worker.filesystem.search'
  | 'worker.filesystem.link.resolve'
  | 'worker.git.branch.list'
  | 'worker.git.executable.get'
  | 'worker.git.remote.get'
  | 'worker.git.worktree.health.get'
  | 'worker.git.diff.get'
  | 'worker.script.execution.get'
  | 'worker.script.execution.list'
  | 'worker.script.execution.groupMembers'
  | 'worker.pipeline.execution.get'
  | 'worker.pipeline.execution.list'
  | 'worker.codeGraph.buildQueue.get'
  | 'worker.codeGraph.status.get'
  | 'worker.codeGraph.query'
  | 'worker.codeGraph.snapshot.export'
  | 'worker.codeGraph.languages.validate'
  | 'worker.operation.receipt.get'
>;

function handlers(
  roots: CanopyQueryHandlerMap<CanopyHandlerContext>['worker.filesystem.roots.list'] = () =>
    rootsResult,
): WorkerQueryHandlers {
  return {
    'worker.agent.provider.list': (): never => {
      throw new Error('Not exercised.');
    },
    'worker.agent.provider.platform.get': (): never => {
      throw new Error('Not exercised.');
    },
    'worker.agent.usageLimits.get': (): never => {
      throw new Error('Not exercised.');
    },
    'worker.filesystem.roots.list': roots,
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
    'worker.operation.receipt.get': (): never => {
      throw new Error('Not exercised.');
    },
  };
}

function createDispatcher(
  roots?: CanopyQueryHandlerMap<CanopyHandlerContext>['worker.filesystem.roots.list'],
  shutdownTimeoutMs = 50,
): CanopyDispatcher<typeof WORKER_QUERY_DEFINITIONS> {
  return createCanopyDispatcher({
    profile: 'worker',
    definitions: WORKER_QUERY_DEFINITIONS,
    handlers: handlers(roots),
    shutdownTimeoutMs,
  });
}

const rootsParams = {
  scope: { workspaceId: 'workspace-1', worktreeId: 'worktree-1' },
};

type ChatSendHandler =
  CanopyInstructionHandlerMap<CanopyHandlerContext>['core.chat.message.send'];
const emptyRuntimeMap: Record<never, never> = {};
const chatSendDefinitions: Pick<
  typeof CANOPY_INSTRUCTION_DEFINITIONS,
  'core.chat.message.send'
> = {
  'core.chat.message.send':
    CANOPY_INSTRUCTION_DEFINITIONS['core.chat.message.send'],
};

function createChatSendDispatcher(
  handler: ChatSendHandler,
): CanopyDispatcher<
  Record<never, never>,
  typeof chatSendDefinitions,
  Record<never, never>
> {
  return createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: emptyRuntimeMap,
      instructions: chatSendDefinitions,
      streams: emptyRuntimeMap,
    },
    handlers: {
      queries: emptyRuntimeMap,
      instructions: { 'core.chat.message.send': handler },
      streams: emptyRuntimeMap,
    },
  });
}

describe('createCanopyDispatcher', () => {
  it('rejects definition/handler maps that disagree with the runtime profile', () => {
    expect(() =>
      createCanopyDispatcher({
        profile: 'core',
        definitions: CANOPY_QUERY_DEFINITIONS,
        // @ts-expect-error Intentionally missing core handlers to verify runtime validation.
        handlers: handlers(),
      }),
    ).toThrow('core.chat.send.receipt');

    expect(() =>
      createCanopyDispatcher({
        profile: 'worker',
        definitions: WORKER_QUERY_DEFINITIONS,
        // @ts-expect-error Intentionally incomplete to verify runtime validation.
        handlers: {
          'worker.agent.provider.list': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.agent.provider.platform.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.agent.usageLimits.get': (): never => {
            throw new Error('Not exercised.');
          },
          'worker.filesystem.roots.list': () => rootsResult,
        },
      }),
    ).toThrow('worker.filesystem.directory.list');

    expect(() =>
      createCanopyDispatcher({
        profile: 'worker',
        definitions: WORKER_QUERY_DEFINITIONS,
        handlers: {
          ...handlers(),
          // @ts-expect-error Intentionally extra to verify runtime validation.
          'worker.filesystem.extra.read': () => ({}),
        },
      }),
    ).toThrow('worker.filesystem.extra.read');
  });

  it('dispatches with validated params, caller, metadata, and a runtime context', async () => {
    const rootHandler = jest.fn(
      (
        _params: CanopyQueryParams<'worker.filesystem.roots.list'>,
        context: CanopyHandlerContext,
      ) => {
        expect(context.requestId).toEqual(expect.any(String));
        expect(context.caller).toEqual(caller);
        expect(context.metadata).toEqual({ traceparent: '00-trace-parent' });
        expect(context.signal.aborted).toBe(false);
        return {
          ...rootsResult,
          futureTopLevel: true,
          roots: [{ ...rootsResult.roots[0], futureRowField: 'retained' }],
        };
      },
    );
    const dispatcher = createDispatcher(rootHandler);

    await expect(
      dispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller,
        metadata: { traceparent: '00-trace-parent' },
      }),
    ).resolves.toEqual({
      ...rootsResult,
      futureTopLevel: true,
      roots: [{ ...rootsResult.roots[0], futureRowField: 'retained' }],
    });
    expect(rootHandler).toHaveBeenCalledTimes(1);
  });

  it.each([
    'toString',
    '__proto__',
    'constructor',
    'worker.filesystem.missing',
  ])('rejects unregistered operation %s before handler entry', async (name) => {
    const handler = jest.fn(() => rootsResult);
    const dispatcher = createDispatcher(handler);
    await expect(
      // @ts-expect-error Untrusted bindings can receive arbitrary method names.
      dispatcher.query(name, {}, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    {
      code: 'core.workspace.unrelated' as const,
      retry: { kind: 'never' as const },
    },
    {
      code: 'worker.filesystem.directory.notFound' as const,
      retry: { kind: 'never' as const },
    },
    { retry: { kind: 'same_idempotency_key' as const } },
  ])(
    'redacts a handler error outside its operation contract: %j',
    async (fields) => {
      const dispatcher = createDispatcher(() => {
        throw new CanopyOperationError({
          kind: 'not_found',
          message: 'private invalid handler error',
          ...fields,
        });
      });
      await expect(
        dispatcher.query('worker.filesystem.roots.list', rootsParams, {
          caller,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'internal',
          message: 'The operation returned an invalid error.',
          retry: { kind: 'never' },
        },
      });
    },
  );

  // CAN-4730 E2-G: a handler's lease comes only from the host transport
  // that checked it; no caller field can name one or a worker settlement.
  const FORGED_CONTEXT_FIELDS = {
    lease: { leaseId: 'forged-lease' },
    leaseId: 'forged-lease',
    workerSettlement: 'forged',
  };
  it.each(
    Object.entries(FORGED_CONTEXT_FIELDS).flatMap(([field, value]) => [
      { field, value, where: 'params' as const },
      { field, value, where: '_meta' as const },
    ]),
  )(
    'refuses a caller-named $field in $where before the handler',
    async ({ field, value, where }) => {
      const handler = jest.fn(() => rootsResult);
      const dispatcher = createDispatcher(handler);
      const call =
        where === 'params'
          ? dispatcher.query(
              'worker.filesystem.roots.list',
              { ...rootsParams, [field]: value },
              { caller },
            )
          : dispatcher.query('worker.filesystem.roots.list', rootsParams, {
              caller,
              metadata: { [field]: value },
            });
      await expect(call).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      expect(handler).not.toHaveBeenCalled();
      if (where === '_meta')
        // The wire envelope refuses it too, before it is ever sent.
        expect(
          CanopyJsonRpcMessageSchema.safeParse({
            jsonrpc: '2.0',
            id: 1,
            method: 'worker.filesystem.roots.list',
            params: { ...rootsParams, _meta: { [field]: value } },
          }).success,
        ).toBe(false);
    },
  );

  it('takes the lease only from the host call options, never from a caller', async () => {
    const seen: CanopyHandlerContext[] = [];
    const dispatcher = createDispatcher((_params, context) => {
      seen.push(context);
      return rootsResult;
    });
    // Call options other than the host's lease never reach the context.
    const untrusted: Record<string, unknown> = {
      caller,
      leaseId: 'forged-lease',
      workerSettlement: (): void => undefined,
    };
    await dispatcher.query('worker.filesystem.roots.list', rootsParams, {
      caller,
      ...untrusted,
    });
    expect(seen[0]).not.toHaveProperty('lease');
    expect(seen[0]).not.toHaveProperty('workerSettlement');
    expect(seen[0]).not.toHaveProperty('leaseId');
    // The host's lease reaches it as a frozen copy.
    const lease = { leaseId: 'host-lease' };
    await dispatcher.query('worker.filesystem.roots.list', rootsParams, {
      caller,
      lease,
    });
    expect(seen[1]?.lease).toEqual(lease);
    expect(seen[1]?.lease).not.toBe(lease);
    expect(Object.isFrozen(seen[1]?.lease)).toBe(true);
  });

  it('rejects idempotency keys on inherently idempotent read queries', async () => {
    const handler = jest.fn(() => rootsResult);
    const dispatcher = createDispatcher(handler);
    await expect(
      dispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller,
        // @ts-expect-error Read queries do not accept keyed-replay metadata.
        metadata: { idempotencyKey: 'not-a-keyed-operation' },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('refuses a dispatch tag on queries, which only instructions carry (CAN-4733)', async () => {
    const handler = jest.fn(() => rootsResult);
    const dispatcher = createDispatcher(handler);
    await expect(
      dispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller,
        // @ts-expect-error Queries and streams do not accept a dispatch tag.
        metadata: { dispatchId: 'tag' },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        message: 'Invalid request metadata.',
      },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('keeps keyed retry guidance when an instruction deadline expires in flight', async () => {
    const dispatcher = createChatSendDispatcher(
      () => new Promise<never>(() => {}),
    );
    await expect(
      dispatcher.instruction(
        'core.chat.message.send',
        {
          scope: rootsParams.scope,
          commandId: 'command-1',
          _meta: { idempotencyKey: 'command-1' },
          chatId: 'chat-1',
          messageId: 'message-1',
          text: 'hello',
        },
        {
          caller: { ...caller, grants: ['core.chat.write'] },
          metadata: {
            idempotencyKey: 'command-1',
            deadlineAt: new Date(Date.now() + 20).toISOString(),
          },
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
  });

  it('keeps a handler retry delay when normalizing keyed retry guidance', async () => {
    const dispatcher = createChatSendDispatcher(() => {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Chat state is busy.',
        retry: { kind: 'same_request', delayMs: 5000 },
      });
    });
    await expect(
      dispatcher.instruction(
        'core.chat.message.send',
        {
          scope: rootsParams.scope,
          commandId: 'command-1',
          _meta: { idempotencyKey: 'command-1' },
          chatId: 'chat-1',
          messageId: 'message-1',
          text: 'hello',
        },
        {
          caller: { ...caller, grants: ['core.chat.write'] },
          metadata: { idempotencyKey: 'command-1' },
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key', delayMs: 5000 },
      },
    });
  });

  it.each(['expired deadline', 'shutdown'])(
    'keeps keyed retry guidance during preparation: %s',
    async (failure) => {
      const handler = jest.fn(() => ({
        commandId: 'command-1',
        revision: 1,
        outcome: 'applied' as const,
      }));
      const dispatcher = createChatSendDispatcher(handler);
      if (failure === 'shutdown') await dispatcher.shutdown();
      await expect(
        dispatcher.instruction(
          'core.chat.message.send',
          {
            scope: rootsParams.scope,
            commandId: 'command-1',
            _meta: { idempotencyKey: 'command-1' },
            chatId: 'chat-1',
            messageId: 'message-1',
            text: 'hello',
          },
          {
            caller: { ...caller, grants: ['core.chat.write'] },
            metadata: {
              idempotencyKey: 'command-1',
              deadlineAt:
                failure === 'expired deadline'
                  ? new Date(Date.now() - 1000).toISOString()
                  : undefined,
            },
          },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: failure === 'shutdown' ? 'unavailable' : 'deadline_exceeded',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it('applies rejection ordering before handler execution', async () => {
    const rootHandler = jest.fn(() => rootsResult);
    const dispatcher = createDispatcher(rootHandler);
    await dispatcher.shutdown();
    await expect(
      // @ts-expect-error Intentionally unknown to verify rejection ordering.
      dispatcher.query('worker.filesystem.missing', {}, {}),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(rootHandler).not.toHaveBeenCalled();
  });

  it('validates metadata, params, callers, and exact grants in order', async () => {
    const rootHandler = jest.fn(() => rootsResult);
    const dispatcher = createDispatcher(rootHandler);

    await expect(
      dispatcher.query(
        'worker.filesystem.roots.list',
        // @ts-expect-error Intentionally malformed to verify validation ordering.
        { nope: true },
        {
          caller: { ...caller, grants: [] },
          metadata: { extra: true },
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        message: 'Invalid request metadata.',
      },
    });
    await expect(
      dispatcher.query(
        'worker.filesystem.roots.list',
        // @ts-expect-error Intentionally malformed to verify parameter validation.
        { nope: true },
        {
          caller: { ...caller, grants: [] },
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        message: 'Invalid operation parameters.',
      },
    });
    await expect(
      dispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller: { ...caller, principalId: '' },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'unauthenticated' },
    });
    await expect(
      dispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller: { ...caller, grants: [] },
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    expect(rootHandler).not.toHaveBeenCalled();
  });

  it("refuses a paired computer's ids before the handler, never serving them as local (CAN-7757)", async () => {
    const handler = jest.fn(() => new Promise<never>(() => {}));
    const dispatcher = createChatSendDispatcher(handler);
    const paired = 'computer-AbCdEfGhIjKlMnOpQrStUv:';
    const send = (ids: {
      workspaceId: string;
      worktreeId: string;
      chatId: string;
    }): Promise<unknown> =>
      dispatcher.instruction(
        'core.chat.message.send',
        {
          scope: { workspaceId: ids.workspaceId, worktreeId: ids.worktreeId },
          commandId: 'command-1',
          _meta: { idempotencyKey: 'command-1' },
          chatId: ids.chatId,
          messageId: 'message-1',
          text: `${paired}canopy in message text is not an address`,
        },
        {
          caller: { ...caller, grants: ['core.chat.write'] },
          metadata: { idempotencyKey: 'command-1' },
        },
      );
    for (const ids of [
      { workspaceId: `${paired}canopy`, worktreeId: 'camel', chatId: 'chat-1' },
      { workspaceId: 'canopy', worktreeId: `${paired}camel`, chatId: 'chat-1' },
      { workspaceId: 'canopy', worktreeId: 'camel', chatId: `${paired}chat-1` },
    ])
      await expect(send(ids)).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          message: 'The parameters name another computer.',
        },
      });
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects pre-aborted calls and already-expired deadlines before invoking handlers', async () => {
    const rootHandler = jest.fn(() => rootsResult);
    const dispatcher = createDispatcher(rootHandler);
    const controller = new AbortController();
    controller.abort();

    await expect(
      dispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'cancelled', retry: { kind: 'never' } },
    });
    await expect(
      dispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller,
        metadata: { deadlineAt: '2000-01-01T00:00:00.000Z' },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_request' },
      },
    });
    expect(rootHandler).not.toHaveBeenCalled();
  });

  it('settles cancellation and deadline races without observing late handler outcomes', async () => {
    const late = deferred<typeof rootsResult>();
    const controller = new AbortController();
    const dispatcher = createDispatcher(() => late.promise);
    const cancelled = dispatcher.query(
      'worker.filesystem.roots.list',
      rootsParams,
      { caller, signal: controller.signal },
    );
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({
      payload: { kind: 'cancelled', retry: { kind: 'never' } },
    });
    late.resolve(rootsResult);
    await Promise.resolve();
    await expect(cancelled).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });

    const deadlineDispatcher = createDispatcher(() => new Promise(() => {}));
    await expect(
      deadlineDispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller,
        metadata: { deadlineAt: new Date(Date.now() + 15).toISOString() },
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_request' },
      },
    });
  });

  it('rejects a synchronous handler result that completes after its deadline', async () => {
    const startedAt = new Date('2026-09-04T12:00:00.000Z');
    const deadlineAt = new Date(startedAt.getTime() + 10).toISOString();
    jest.useFakeTimers({ now: startedAt });
    const dispatcher = createDispatcher(() => {
      jest.setSystemTime(new Date(startedAt.getTime() + 11));
      return rootsResult;
    });

    try {
      await expect(
        dispatcher.query('worker.filesystem.roots.list', rootsParams, {
          caller,
          metadata: { deadlineAt },
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'deadline_exceeded',
          retry: { kind: 'same_request' },
        },
      });
    } finally {
      await dispatcher.shutdown();
      jest.useRealTimers();
    }
  });

  it('bounds long-range deadline timers instead of overflowing the host timer', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00.000Z') });
    const gate = deferred<typeof rootsResult>();
    const timeoutSpy = jest.spyOn(global, 'setTimeout');
    const dispatcher = createDispatcher(() => gate.promise);
    const pending = dispatcher.query(
      'worker.filesystem.roots.list',
      rootsParams,
      {
        caller,
        metadata: { deadlineAt: '2026-02-01T00:00:00.000Z' },
      },
    );

    try {
      expect(timeoutSpy).toHaveBeenCalledWith(
        expect.any(Function),
        2_147_483_647,
      );
    } finally {
      gate.resolve(rootsResult);
      await expect(pending).resolves.toEqual(rootsResult);
      await dispatcher.shutdown();
      timeoutSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('converts malformed results and unknown throws to redacted internal errors', async () => {
    const malformed = createDispatcher(
      // @ts-expect-error Intentionally malformed to verify result validation.
      () => ({
        roots: [{ secret: true }],
      }),
    );
    await expect(
      malformed.query('worker.filesystem.roots.list', rootsParams, { caller }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'internal',
        message: 'The operation returned an invalid result.',
      },
    });

    const thrown = createDispatcher(() => {
      throw new Error('secret host path /private/example');
    });
    await expect(
      thrown.query('worker.filesystem.roots.list', rootsParams, { caller }),
    ).rejects.toMatchObject({
      payload: { kind: 'internal', message: 'The operation failed.' },
    });
  });

  it('preserves typed operation errors without serializing runtime causes', async () => {
    const cause = new Error('runtime-only cause');
    const operationError = new CanopyOperationError(
      {
        kind: 'not_found',
        message: 'The requested root was not found.',
        code: 'worker.filesystem.roots.notFound',
        retry: { kind: 'never' },
      },
      cause,
    );
    const dispatcher = createDispatcher(() => {
      throw operationError;
    });

    const rejection = dispatcher.query(
      'worker.filesystem.roots.list',
      rootsParams,
      { caller },
    );
    await expect(rejection).rejects.toBe(operationError);
    expect(operationError.runtimeCause).toBe(cause);
    expect(JSON.stringify(operationError)).toBe(
      JSON.stringify(operationError.payload),
    );
    expect(JSON.stringify(operationError)).not.toContain('runtime-only cause');
  });

  it('drains completed work and bounds/idempotently interrupts stuck work on shutdown', async () => {
    const gate = deferred<typeof rootsResult>();
    const draining = createDispatcher(() => gate.promise, 100);
    const active = draining.query('worker.filesystem.roots.list', rootsParams, {
      caller,
    });
    const shutdown = draining.shutdown();
    expect(draining.shutdown()).toBe(shutdown);
    await expect(
      draining.query('worker.filesystem.roots.list', rootsParams, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    gate.resolve(rootsResult);
    await expect(active).resolves.toEqual(rootsResult);
    await expect(shutdown).resolves.toBeUndefined();

    const stuck = createDispatcher(() => new Promise(() => {}), 20);
    const stuckCall = stuck.query('worker.filesystem.roots.list', rootsParams, {
      caller,
    });
    const startedAt = Date.now();
    await expect(stuck.shutdown()).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(500);
    await expect(stuckCall).rejects.toMatchObject({
      payload: { kind: 'cancelled', retry: { kind: 'never' } },
    });
  });
});

describe('array bounds before the params schema runs (CAN-9223)', () => {
  const named = CanopyStreamCursorSchema.pick({ daemonEpoch: true });
  const text = CanopyStreamCursorSchema.shape.daemonEpoch;
  let itemChecks = 0;
  const item = text.refine(() => {
    itemChecks += 1;
    return true;
  });
  const listParams = named.extend({
    items: item.array().max(4),
    loose: text.array().optional(),
    blob: canopyJsonValueSchemaWithin(1_000_000).optional(),
    cursor: CanopyStreamCursorSchema.nullable().optional(),
  });
  interface ListParams {
    daemonEpoch: string;
    items: string[];
    loose?: string[];
    blob?: { rows: number[] };
  }
  const answer = (
    items: string[],
  ): { daemonEpoch: string; sequence: number } => ({
    daemonEpoch: 'maple',
    sequence: items.length,
  });
  const example = {
    plane: 'core',
    domain: 'example',
    version: 1,
    placement: 'core-only',
    requiredGrants: [],
    error: CanopyErrorPayloadSchema,
  } as const;
  const definitions = {
    queries: defineCanopyQueryRegistry('core', {
      'core.example.list': defineCanopyQuery({
        ...example,
        idempotency: 'inherent',
        params: listParams,
        result: CanopyStreamCursorSchema,
      }),
    }),
    instructions: defineCanopyInstructionRegistry('core', {
      'core.example.write': defineCanopyInstruction({
        ...example,
        idempotency: 'none',
        params: listParams,
        result: CanopyStreamCursorSchema,
      }),
    }),
    streams: defineCanopyStreamRegistry('core', {
      'core.example.watch': defineCanopyStream({
        ...example,
        idempotency: 'inherent',
        params: listParams,
        item: CanopyStreamCursorSchema,
        end: CanopyStreamEndSchema,
      }),
    }),
  };
  const handled: string[] = [];
  const listDispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions,
    handlers: {
      queries: {
        'core.example.list': ({ items }) => {
          handled.push('query');
          return answer(items);
        },
      },
      instructions: {
        'core.example.write': ({ items }) => {
          handled.push('instruction');
          return answer(items);
        },
      },
      streams: {
        'core.example.watch': () => {
          handled.push('stream');
          return Promise.resolve();
        },
      },
    },
  });
  const everyKind = (params: ListParams): Array<() => Promise<unknown>> => [
    () => listDispatcher.query('core.example.list', params, { caller }),
    () => listDispatcher.instruction('core.example.write', params, { caller }),
    () => listDispatcher.openStream('core.example.watch', params, { caller }),
  ];
  const refusal = async (call: Promise<unknown>): Promise<unknown> =>
    call.then(
      () => {
        throw new Error('The call was admitted.');
      },
      (error: unknown) => error,
    );
  const expectRefusal = (error: unknown, message: string): void => {
    expect(error).toBeInstanceOf(CanopyOperationError);
    expect(error).toMatchObject({
      payload: {
        kind: 'invalid_argument',
        message: `Invalid operation parameters. ${message}.`,
        retry: { kind: 'never' },
      },
    });
  };
  const expectRefused = async (
    params: ListParams,
    message: string,
  ): Promise<void> => {
    for (const call of everyKind(params))
      expectRefusal(await refusal(call()), message);
  };
  const thrown = (run: () => void): CanopyOperationError => {
    try {
      run();
    } catch (error) {
      if (error instanceof CanopyOperationError) return error;
      throw error;
    }
    throw new Error('The params were admitted.');
  };
  const sparse = (length: number): string[] => {
    const list: string[] = [];
    list.length = length;
    list[0] = 'maple';
    list[length - 1] = 'birch';
    return list;
  };

  beforeEach(() => {
    itemChecks = 0;
    handled.length = 0;
  });

  it('refuses a sparse or overlong declared list for every call kind before any item is checked', async () => {
    const holes = sparse(1_000_000);
    const heapBefore = process.memoryUsage().heapUsed;
    const errors: unknown[] = [];
    for (const call of everyKind({ daemonEpoch: 'maple', items: holes }))
      errors.push(await refusal(call()));
    const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
    expect(itemChecks).toBe(0);
    expect(handled).toEqual([]);
    expect(heapGrowth).toBeLessThan(64 * 1024 * 1024);
    for (const error of errors)
      expectRefusal(error, 'params.items has more than 4 items');
    await expectRefused(
      { daemonEpoch: 'maple', items: sparse(3) },
      'params.items[1] is a gap in a list',
    );
    await expectRefused(
      {
        daemonEpoch: 'maple',
        items: ['maple', 'birch', 'cedar', 'alder', 'aspen'],
      },
      'params.items has more than 4 items',
    );
    expect(itemChecks).toBe(0);
    expect(handled).toEqual([]);
  });

  it('admits a list at its cap and caps an undeclared list at the default', async () => {
    await expect(
      listDispatcher.query(
        'core.example.list',
        { daemonEpoch: 'maple', items: ['maple', 'birch', 'cedar', 'alder'] },
        { caller },
      ),
    ).resolves.toEqual(answer(['maple', 'birch', 'cedar', 'alder']));
    await expect(
      listDispatcher.query(
        'core.example.list',
        {
          daemonEpoch: 'maple',
          items: [],
          loose: new Array<string>(UNDECLARED_ARRAY_MAX_ITEMS).fill('oak'),
        },
        { caller },
      ),
    ).resolves.toEqual(answer([]));
    await expectRefused(
      {
        daemonEpoch: 'maple',
        items: [],
        loose: new Array<string>(UNDECLARED_ARRAY_MAX_ITEMS + 1).fill('oak'),
      },
      `params.loose has more than ${String(UNDECLARED_ARRAY_MAX_ITEMS)} items`,
    );
  });

  it('leaves an opaque value to its own schema', async () => {
    await expect(
      listDispatcher.query(
        'core.example.list',
        {
          daemonEpoch: 'maple',
          items: [],
          blob: { rows: new Array<number>(20_001).fill(0) },
        },
        { caller },
      ),
    ).resolves.toEqual(answer([]));
  });

  it('refuses past the depth limit and the value budget without repeating the request', () => {
    let deepSchema: CanopySchema = named;
    let deepValue: Record<string, unknown> = { daemonEpoch: 'private-value' };
    for (let level = 0; level <= ARRAY_BOUNDS_MAX_DEPTH + 2; level += 1) {
      deepSchema = named.extend({ inner: deepSchema });
      deepValue = { daemonEpoch: 'private-value', inner: deepValue };
    }
    const deep = thrown(() => refuseUnboundedArrays(deepSchema, deepValue));
    expect(deep.payload.kind).toBe('invalid_argument');
    expect(deep.payload.message).toContain(
      `is nested more than ${String(ARRAY_BOUNDS_MAX_DEPTH)} levels deep`,
    );
    expect(deep.payload.message).not.toContain('private');

    const gridSchema = named.extend({
      grid: named.extend({ tags: text.array() }).array(),
    });
    const tags = new Array<string>(100).fill('private-value');
    const grid = Array.from(
      { length: Math.ceil(ARRAY_BOUNDS_MAX_NODES / 100) },
      () => ({ daemonEpoch: 'private-value', tags }),
    );
    const wide = thrown(() =>
      refuseUnboundedArrays(gridSchema, { daemonEpoch: 'maple', grid }),
    );
    expect(wide.payload.kind).toBe('invalid_argument');
    expect(wide.payload.retry).toEqual({ kind: 'never' });
    expect(wide.payload.message).toMatch(
      new RegExp(
        `^Invalid operation parameters\\. params\\.grid\\[\\d+\\]\\.tags\\[\\d+\\] takes the request past ${String(ARRAY_BOUNDS_MAX_NODES)} values\\.$`,
      ),
    );
  });

  it('bounds records, sets and schema types the walk does not know before they are parsed', () => {
    const entries = (count: number): Record<string, number> =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `private-key-${String(index)}`,
          index,
        ]),
      );
    const declared = named.extend({
      inputs: boundedRecord(WorkerPipelineLaunchSnapshotSchema, 3),
    });
    expect(() =>
      refuseUnboundedArrays(declared, {
        daemonEpoch: 'maple',
        inputs: entries(3),
      }),
    ).not.toThrow();
    const overDeclared = thrown(() =>
      refuseUnboundedArrays(declared, {
        daemonEpoch: 'maple',
        inputs: entries(4),
      }),
    );
    expect(overDeclared.payload.kind).toBe('invalid_argument');
    expect(overDeclared.payload.retry).toEqual({ kind: 'never' });
    expect(overDeclared.payload.message).toBe(
      'Invalid operation parameters. params.inputs has more than 3 entries.',
    );

    const undeclared = named.extend({
      inputs: WorkerPipelineLaunchSnapshotSchema,
    });
    const overDefault = thrown(() =>
      refuseUnboundedArrays(undeclared, {
        daemonEpoch: 'maple',
        inputs: entries(UNDECLARED_RECORD_MAX_ENTRIES + 1),
      }),
    );
    expect(overDefault.payload.message).toBe(
      `Invalid operation parameters. params.inputs has more than ${String(UNDECLARED_RECORD_MAX_ENTRIES)} entries.`,
    );
    expect(overDefault.payload.message).not.toContain('private');

    const setSchema = {
      _zod: { def: { type: 'set', valueType: text }, bag: { maximum: 2 } },
    };
    expect(() =>
      refuseUnboundedArrays(setSchema, new Set(['maple', 'birch'])),
    ).not.toThrow();
    expect(
      thrown(() =>
        refuseUnboundedArrays(setSchema, new Set(['maple', 'birch', 'cedar'])),
      ).payload.message,
    ).toBe('Invalid operation parameters. params has more than 2 items.');

    const rows = {
      rows: new Array<number>(UNDECLARED_ARRAY_MAX_ITEMS + 1).fill(0),
    };
    expect(
      thrown(() =>
        refuseUnboundedArrays({ _zod: { def: { type: 'mystery' } } }, rows),
      ).payload.message,
    ).toBe(
      `Invalid operation parameters. params.* has more than ${String(UNDECLARED_ARRAY_MAX_ITEMS)} items.`,
    );
    expect(() =>
      refuseUnboundedArrays({ _zod: { def: { type: 'custom' } } }, rows),
    ).not.toThrow();
  });

  it('bounds every list, set and record a dispatchable operation declares at its declared cap, and meets no schema type it does not know', () => {
    const followed = new Set([
      'array',
      'tuple',
      'set',
      'object',
      'record',
      'union',
      'intersection',
      'pipe',
      'lazy',
      'optional',
      'nullable',
      'default',
      'prefault',
      'catch',
      'readonly',
      'nonoptional',
    ]);
    // Leaves whose own parse never visits list items one by one.
    const opaqueLeaves = new Set([
      'unknown',
      'any',
      'custom',
      'string',
      'number',
      'boolean',
      'literal',
      'enum',
      'never',
      'null',
      'transform',
      'template_literal',
    ]);
    const field = (value: unknown, key: string): unknown =>
      typeof value === 'object' && value !== null
        ? Reflect.get(value, key)
        : undefined;
    const isSchema = (value: unknown): value is CanopySchema =>
      typeof field(field(field(value, '_zod'), 'def'), 'type') === 'string';
    const operations = new Map<string, CanopySchema>();
    for (const registry of Object.values(canopyCore))
      if (typeof registry === 'object' && registry !== null)
        for (const [name, definition] of Object.entries(registry)) {
          const params: unknown = field(definition, 'params');
          if (typeof field(definition, 'kind') === 'string' && isSchema(params))
            operations.set(name, params);
        }
    expect(operations.size).toBeGreaterThan(500);

    const unknownTypes = new Set<string>();
    let probes = 0;
    let recordProbes = 0;
    for (const [name, params] of operations) {
      const caps = new Map<
        string,
        { path: Array<string | number>; cap: number }
      >();
      const records: Array<{ path: Array<string | number>; cap: number }> = [];
      const visiting = new Set<unknown>();
      const visit = (schema: unknown, path: Array<string | number>): void => {
        if (visiting.has(schema) || path.length > ARRAY_BOUNDS_MAX_DEPTH)
          return;
        const internals = field(schema, '_zod');
        const definition = field(internals, 'def');
        const type = field(definition, 'type');
        if (typeof type !== 'string') return;
        if (!followed.has(type)) {
          if (!opaqueLeaves.has(type)) unknownTypes.add(`${name}: ${type}`);
          return;
        }
        visiting.add(schema);
        const next = (inner: unknown, segment?: string | number): void =>
          visit(inner, segment === undefined ? path : [...path, segment]);
        if (type === 'array' || type === 'tuple') {
          const maximum = field(field(internals, 'bag'), 'maximum');
          const items = field(definition, 'items');
          const cap =
            type === 'tuple' &&
            Array.isArray(items) &&
            !field(definition, 'rest')
              ? items.length
              : typeof maximum === 'number'
                ? maximum
                : UNDECLARED_ARRAY_MAX_ITEMS;
          const key = JSON.stringify(path);
          caps.set(key, { path, cap: Math.max(cap, caps.get(key)?.cap ?? 0) });
          if (type === 'array') next(field(definition, 'element'), 0);
          else if (Array.isArray(items))
            for (const item of items) next(item, 0);
        } else if (type === 'set') {
          // No params set exists yet; R2 requires one to declare `.max()`.
          const maximum = field(field(internals, 'bag'), 'maximum');
          expect(typeof maximum).toBe('number');
        } else if (type === 'object') {
          const shape = field(definition, 'shape');
          if (typeof shape === 'object' && shape !== null)
            for (const [key, inner] of Object.entries(shape)) next(inner, key);
          const catchall = field(definition, 'catchall');
          if (field(field(field(catchall, '_zod'), 'def'), 'type') !== 'never')
            next(catchall, '*');
        } else if (type === 'record') {
          // The bound the walk compiles must be the cap the catalog declares.
          const declared: unknown = Reflect.apply(
            Reflect.get(schema as object, 'meta') as () => unknown,
            schema,
            [],
          );
          const cap = field(declared, 'maxProperties');
          expect(typeof cap).toBe('number');
          if (typeof cap === 'number') records.push({ path, cap });
          next(field(definition, 'valueType'), '*');
        } else if (type === 'union') {
          const options = field(definition, 'options');
          if (Array.isArray(options))
            for (const option of options) next(option);
        } else if (type === 'intersection') {
          next(field(definition, 'left'));
          next(field(definition, 'right'));
        } else if (type === 'pipe') {
          const input = field(definition, 'in');
          next(
            field(field(field(input, '_zod'), 'def'), 'type') === 'transform'
              ? field(definition, 'out')
              : input,
          );
        } else if (type === 'lazy') next(field(internals, 'innerType'));
        else next(field(definition, 'innerType'));
        visiting.delete(schema);
      };
      visit(params, []);
      for (const { path, cap } of caps.values()) {
        let value: unknown = new Array<null>(cap + 1).fill(null);
        for (const segment of [...path].reverse())
          value =
            typeof segment === 'number'
              ? [value]
              : { [segment === '*' ? 'maple' : segment]: value };
        const refused = thrown(() => refuseUnboundedArrays(params, value));
        expect(refused.payload.kind).toBe('invalid_argument');
        expect(refused.payload.message).toContain(
          `has more than ${String(cap)} item`,
        );
        probes += 1;
      }
      for (const { path, cap } of records) {
        const entries = (count: number): Record<string, null> =>
          Object.fromEntries(
            Array.from({ length: count }, (_, index) => [
              `k${String(index)}`,
              null,
            ]),
          );
        const at = (inner: unknown): unknown =>
          [...path]
            .reverse()
            .reduce<unknown>(
              (value, segment) =>
                typeof segment === 'number'
                  ? [value]
                  : { [segment === '*' ? 'maple' : segment]: value },
              inner,
            );
        expect(() =>
          refuseUnboundedArrays(params, at(entries(cap))),
        ).not.toThrow();
        const refused = thrown(() =>
          refuseUnboundedArrays(params, at(entries(cap + 1))),
        );
        expect(refused.payload.message).toContain(
          `has more than ${String(cap)} ${cap === 1 ? 'entry' : 'entries'}`,
        );
        recordProbes += 1;
      }
    }
    expect([...unknownTypes]).toEqual([]);
    expect(probes).toBeGreaterThan(150);
    expect(recordProbes).toBeGreaterThanOrEqual(44);
  });

  it('refuses terminal names past the record cap before reading a name', () => {
    let reads = 0;
    const names = (count: number): Record<string, string> => {
      const value: Record<string, string> = {};
      for (let index = 0; index < count; index += 1)
        Object.defineProperty(value, `terminal-${String(index)}`, {
          enumerable: true,
          get: () => {
            reads += 1;
            return 'Build';
          },
        });
      return value;
    };
    const apply = (terminalCustomNames: Record<string, string>): unknown => ({
      client: {
        projectId: 'maple',
        worktreeId: 'birch',
        legacyLayout: 'workspaces',
        incarnation: null,
      },
      producer: { id: 'producer', runId: 'run' },
      seq: 1,
      ops: [
        {
          op: 'layout.save',
          servedIds: [],
          referencedIds: [],
          bindings: [],
          terminalCustomNames,
        },
      ],
    });
    const atCap = WorkerTerminalRecordApplyParamsSchema.safeParse(
      apply(names(WORKER_TERMINAL_RECORD_MAX_TERMINALS)),
    );
    expect(atCap.success).toBe(true);
    expect(reads).toBe(WORKER_TERMINAL_RECORD_MAX_TERMINALS);
    reads = 0;
    const over = WorkerTerminalRecordApplyParamsSchema.safeParse(
      apply(names(WORKER_TERMINAL_RECORD_MAX_TERMINALS + 1)),
    );
    expect(over.success).toBe(false);
    // The params are a union, so the cap's issue sits inside its branches.
    expect(JSON.stringify(over.error?.issues)).toContain(
      `At most ${String(WORKER_TERMINAL_RECORD_MAX_TERMINALS)} terminal names`,
    );
    expect(reads).toBe(0);
  });

  it('accepts 10,000 commit paths and refuses 10,001 as invalid params, whether or not the walk runs first', () => {
    const commit = (count: number): unknown => ({
      scope: { workspaceId: 'maple', worktreeId: 'birch' },
      expectedHeadSha: 'a'.repeat(40),
      paths: Array.from({ length: count }, (_, index) => `f${String(index)}`),
    });
    expect(() =>
      refuseUnboundedArrays(
        WorkerGitCommitParamsSchema,
        commit(WORKER_GIT_PATHS_MAX_ITEMS),
      ),
    ).not.toThrow();
    expect(
      WorkerGitCommitParamsSchema.safeParse(commit(WORKER_GIT_PATHS_MAX_ITEMS))
        .success,
    ).toBe(true);
    const refused = thrown(() =>
      refuseUnboundedArrays(
        WorkerGitCommitParamsSchema,
        commit(WORKER_GIT_PATHS_MAX_ITEMS + 1),
      ),
    );
    expect(refused.payload).toMatchObject({
      kind: 'invalid_argument',
      message: `Invalid operation parameters. params.paths has more than ${String(WORKER_GIT_PATHS_MAX_ITEMS)} items.`,
      retry: { kind: 'never' },
    });
    const parsed = WorkerGitCommitParamsSchema.safeParse(
      commit(WORKER_GIT_PATHS_MAX_ITEMS + 1),
    );
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map(({ code, path }) => [code, path])).toEqual([
      ['too_big', ['paths']],
    ]);
  });

  it('imports a code-graph snapshot at its byte cap and refuses one byte more as invalid params, writing nothing', async () => {
    const maxBytes = 1_048_576;
    const written: number[] = [];
    const snapshotDispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: defineCanopyQueryRegistry('core', {}),
        streams: defineCanopyStreamRegistry('core', {}),
        instructions: defineCanopyInstructionRegistry('core', {
          'core.example.import': defineCanopyInstruction({
            ...example,
            idempotency: 'none',
            params: WorkerCodeGraphSnapshotImportParamsSchema.extend({
              snapshot: codeGraphSnapshotJsonWithin(maxBytes),
            }),
            result: CanopyStreamCursorSchema,
          }),
        }),
      },
      handlers: {
        queries: {},
        streams: {},
        instructions: {
          'core.example.import': ({ snapshot }) => {
            written.push(typeof snapshot === 'string' ? snapshot.length : -1);
            return { daemonEpoch: 'maple', sequence: written.length };
          },
        },
      },
    });
    // A JSON string serializes with its two quotes.
    const importing = (bytes: number): Promise<unknown> =>
      snapshotDispatcher.instruction(
        'core.example.import',
        {
          scope: { workspaceId: 'maple', worktreeId: 'birch' },
          snapshot: 'x'.repeat(bytes - 2),
        },
        { caller },
      );
    expect(await refusal(importing(maxBytes + 1))).toMatchObject({
      payload: {
        kind: 'invalid_argument',
        message: 'Invalid operation parameters.',
        retry: { kind: 'never' },
      },
    });
    expect(written).toEqual([]);
    await expect(importing(maxBytes)).resolves.toMatchObject({ sequence: 1 });
    expect(written).toEqual([maxBytes - 2]);
  });

  it('builds the snapshot import params from that factory at the 256 MiB cap', () => {
    expect(WORKER_CODE_GRAPH_SNAPSHOT_MAX_BYTES).toBe(256 * 1024 * 1024);
    const { snapshot } = WorkerCodeGraphSnapshotImportParamsSchema.shape;
    expect(Reflect.get(snapshot, CODE_GRAPH_SNAPSHOT_MAX_BYTES_MARKER)).toBe(
      WORKER_CODE_GRAPH_SNAPSHOT_MAX_BYTES,
    );
  });
});
