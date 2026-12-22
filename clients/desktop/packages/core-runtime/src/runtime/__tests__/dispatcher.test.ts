import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertPreparedCollection,
  CollectionStoreRefusal,
  createCollectionStore,
  type CollectionStoreOptions,
} from '../../node/catalog/collection-store';
import { createCoreCollectionStoreHandlers } from '../../node/catalog/collection-store-handlers';
import { createCoreVoiceHandlers } from '../../voice/handlers';
import { createCoreDictationHandlers } from '../../dictation/handlers';
import type { CoreDictationHost } from '../../dictation/ports';
import {
  CanopyJsonRpcMessageSchema,
  CANOPY_QUERY_DEFINITIONS,
  CANOPY_INSTRUCTION_DEFINITIONS,
  WORKER_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyGrantName,
  type CanopyInstructionHandlerMap,
  type CanopyQueryHandlerMap,
  type CanopyQueryParams,
} from '@canopy/protocol/canopy-core';

import {
  attachDispatcherPreAdmissionToken,
  CanopyOperationError,
  consumeDispatcherNotAdmittedError,
  createCanopyDispatcher,
} from '../dispatcher';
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
import * as autoDeleteCodecs from '../../node/work-entries/auto-delete-codecs';
import * as autoDeleteStore from '../../node/work-entries/auto-delete-store';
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
  shutdownOptions: {
    shutdownTimeoutMs?: number;
    onShutdownAbandoned?: (operations: readonly string[]) => void;
  } = {},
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
    ...shutdownOptions,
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

  it('refuses a Ledger caller binding from any caller without core.ledger.host, before the handler (CAN-9905 LG-3a SEC)', async () => {
    const seen: CanopyHandlerContext[] = [];
    const dispatcher = createDispatcher((_params, context) => {
      seen.push(context);
      return rootsResult;
    });
    const forged = { ledgerCallerBinding: '{"binding":{"role":"owner"}}' };
    await expect(
      dispatcher.query('worker.filesystem.roots.list', rootsParams, {
        caller,
        metadata: forged,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(seen).toHaveLength(0);
    // Main's Ledger connection holds the host grant and may forward one.
    await dispatcher.query('worker.filesystem.roots.list', rootsParams, {
      caller: { ...caller, grants: [...caller.grants, 'core.ledger.host'] },
      metadata: forged,
    });
    expect(seen[0]?.metadata.ledgerCallerBinding).toBe(
      forged.ledgerCallerBinding,
    );
  });

  type ReservedKey = (typeof canopyCore.CANOPY_HOST_RESERVED_METADATA)[number];
  const expectedGrants: Record<ReservedKey, CanopyGrantName | null> = {
    dispatchId: null,
    hookExecutionContext: null,
    repositorySelectionPath: null,
    temporaryRepositorySelection: 'core.workspace.repository.write',
    pluginDefaultsPreimage: null,
    expectedCloudAccountId: null,
    ledgerCallerBinding: 'core.ledger.host',
    sourceChangeSelection: 'core.workspace.sourceRepo.write',
    archivePublication: 'core.archive.storage',
  };

  it('lists a dispatcher grant (or none) for every host-reserved metadata key (CAN-9905 LG-3a n2)', () => {
    expect(Object.keys(expectedGrants).sort()).toEqual(
      [...canopyCore.CANOPY_HOST_RESERVED_METADATA].sort(),
    );
    expect(canopyCore).toHaveProperty(
      'CANOPY_HOST_RESERVED_METADATA_GRANTS',
      expectedGrants,
    );
  });

  const reservedSamples: Required<
    Pick<canopyCore.CanopyRequestMetadata, ReservedKey>
  > = {
    dispatchId: 'dispatch-1',
    hookExecutionContext: 'host-context',
    repositorySelectionPath: '/repo',
    temporaryRepositorySelection: {
      grantId: '4a058c41-6e62-4887-96f6-c9ba897139f3',
      proposedId: 'temp',
      repos: [{ name: 'Repo', path: '/repo' }],
    },
    pluginDefaultsPreimage: 'a'.repeat(64),
    expectedCloudAccountId: 'account-1',
    ledgerCallerBinding: '{"binding":{"role":"owner"}}',
    sourceChangeSelection: '{}',
    archivePublication: {
      archiveId: 'item',
      appManaged: false,
      stageId: '4a058c41-6e62-4887-96f6-c9ba897139f3',
      createdAt: '2026-01-01T00:00:00.000Z',
      revision: 'a'.repeat(64),
      previousRevision: null,
    },
  };

  it.each([...canopyCore.CANOPY_HOST_RESERVED_METADATA])(
    'gates host-reserved %s on its table grant before the handler (CAN-9905 LG-3a n2)',
    async (key) => {
      const seen: unknown[] = [];
      const dispatcher = createChatSendDispatcher((_params, context) => {
        seen.push(context.metadata[key]);
        // Reaching the handler is the admission under test.
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'admitted',
          retry: { kind: 'never' },
        });
      });
      const admitted = { payload: { message: 'admitted' } };
      const send = (grants: readonly CanopyGrantName[]): Promise<unknown> =>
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
            caller: { ...caller, grants: ['core.chat.write', ...grants] },
            metadata: {
              idempotencyKey: 'command-1',
              [key]: reservedSamples[key],
            },
          },
        );
      const grant = expectedGrants[key];
      expect(canopyCore).toHaveProperty(
        ['CANOPY_HOST_RESERVED_METADATA_GRANTS', key],
        grant,
      );
      if (grant === null) {
        // No dispatcher grant: the handler or host that reads it gates it.
        await expect(send([])).rejects.toMatchObject(admitted);
        expect(seen).toEqual([reservedSamples[key]]);
        return;
      }
      await expect(send([])).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      expect(seen).toHaveLength(0);
      await expect(send([grant])).rejects.toMatchObject(admitted);
      expect(seen).toEqual([reservedSamples[key]]);
    },
  );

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

  it('records a deep, frozen pre-admission proof that a wrapper cannot rewrite (CAN-9905)', async () => {
    const dispatcher = createDispatcher();
    await dispatcher.shutdown();
    const [options, token] = attachDispatcherPreAdmissionToken({ caller });
    const thrown: unknown = await dispatcher
      .query('worker.filesystem.roots.list', rootsParams, options)
      .catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(CanopyOperationError);
    if (!(thrown instanceof CanopyOperationError)) return;
    const recordedRetry = { ...thrown.payload.retry };
    // A wrapper adjusting the thrown error's retry in place, as it rethrows.
    Reflect.set(thrown.payload.retry, 'kind', 'never');
    Reflect.deleteProperty(thrown.payload.retry, 'delayMs');
    const proof = consumeDispatcherNotAdmittedError(
      thrown,
      token,
      'worker.filesystem.roots.list',
    );
    expect(proof?.retry).toEqual(recordedRetry);
    expect(recordedRetry.kind).not.toBe('never');
    expect(Object.isFrozen(proof)).toBe(true);
    expect(Object.isFrozen(proof?.retry)).toBe(true);
  });

  it('answers a plain operation error with the one payload it validated, keeping its identity (CAN-9905)', async () => {
    const operationError = new CanopyOperationError({
      kind: 'not_found',
      message: 'The requested root was not found.',
      code: 'worker.filesystem.roots.notFound',
      retry: { kind: 'never' },
    });
    let flipped = false;
    // A nested getter that answers differently once validation has passed.
    Reflect.set(operationError.payload, 'retry', {
      get kind(): string {
        return flipped ? 'same_request' : 'never';
      },
    });
    const dispatcher = createDispatcher(() => {
      throw operationError;
    });
    const thrown: unknown = await dispatcher
      .query('worker.filesystem.roots.list', rootsParams, { caller })
      .catch((error: unknown) => error);
    expect(thrown).toBe(operationError);
    flipped = true;
    expect(operationError.payload.retry).toEqual({ kind: 'never' });
    expect(Object.isFrozen(operationError.payload)).toBe(true);
    expect(Object.isFrozen(operationError.payload.retry)).toBe(true);
  });

  it('keeps the identity and class of a host refusal subclass it pins (CAN-9905)', async () => {
    // A host's own refusal class is recognized downstream by `instanceof`
    // (the desktop Files route's outage refusal is one).
    class HostOutageRefusal extends CanopyOperationError {}
    const refusal = new HostOutageRefusal({
      kind: 'unavailable',
      message: 'The background service is unavailable.',
      retry: { kind: 'same_request' },
    });
    const dispatcher = createDispatcher(() => {
      throw refusal;
    });
    const thrown: unknown = await dispatcher
      .query('worker.filesystem.roots.list', rootsParams, { caller })
      .catch((error: unknown) => error);
    expect(thrown).toBe(refusal);
    expect(thrown).toBeInstanceOf(HostOutageRefusal);
    expect(Object.isFrozen(refusal.payload)).toBe(true);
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
    // Observed while shutdown aborts it, so it is never unhandled.
    await Promise.all([
      expect(stuckCall).rejects.toMatchObject({
        payload: { kind: 'cancelled', retry: { kind: 'never' } },
      }),
      expect(stuck.shutdown()).resolves.toBeUndefined(),
    ]);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  describe('one shutdown budget for every live call (CAN-9910)', () => {
    afterEach(() => {
      jest.useRealTimers();
    });
    const send = (
      dispatcher: ReturnType<typeof createChatSendDispatcher>,
      signal?: AbortSignal,
      deadlineAt?: string,
    ): Promise<unknown> => {
      const sent = dispatcher.instruction(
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
            ...(deadlineAt && { deadlineAt }),
          },
          ...(signal && { signal }),
        },
      );
      // Observed before any timer runs, so the abort is never unhandled.
      sent.catch((): void => undefined);
      return sent;
    };
    const closedFlag = (dispatcher: {
      shutdown(): Promise<void>;
    }): { closed: boolean; done: Promise<void> } => {
      const flag = { closed: false, done: Promise.resolve() };
      flag.done = dispatcher.shutdown().then(() => {
        flag.closed = true;
      });
      return flag;
    };

    it.each([
      [4000, 3750],
      [100, 75],
      [8, 6],
    ])(
      'with a %i ms budget, aborts at %i ms and closes once a handler that honours its abort stops',
      async (shutdownTimeoutMs, abortAtMs) => {
        jest.useFakeTimers();
        const startedAt = Date.now();
        const abortedAt: number[] = [];
        const abandoned = jest.fn();
        const dispatcher = createChatSendDispatcher(
          (_params, context) =>
            new Promise<never>((_resolve, reject) => {
              context.signal.addEventListener('abort', () => {
                abortedAt.push(Date.now() - startedAt);
                reject(new Error('Stopped.'));
              });
            }),
          { shutdownTimeoutMs, onShutdownAbandoned: abandoned },
        );
        const sent = send(dispatcher);
        const shutdown = closedFlag(dispatcher);
        await jest.advanceTimersByTimeAsync(abortAtMs - 1);
        expect(abortedAt).toEqual([]);
        expect(shutdown.closed).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(abortedAt).toEqual([abortAtMs]);
        expect(shutdown.closed).toBe(true);
        await expect(sent).rejects.toMatchObject({
          payload: { kind: 'cancelled' },
        });
        expect(abandoned).not.toHaveBeenCalled();
      },
    );

    it('stops waiting at the deadline and reports a handler that ignores its abort, even when the report throws', async () => {
      jest.useFakeTimers();
      const late = deferred<never>();
      const abandoned = jest.fn((): void => {
        throw new Error('The log is gone.');
      });
      const dispatcher = createChatSendDispatcher(() => late.promise, {
        shutdownTimeoutMs: 4000,
        onShutdownAbandoned: abandoned,
      });
      const sent = send(dispatcher);
      const shutdown = closedFlag(dispatcher);
      await jest.advanceTimersByTimeAsync(3750);
      // The caller has its answer at the abort; the handler is still live.
      await expect(sent).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      await jest.advanceTimersByTimeAsync(249);
      expect(shutdown.closed).toBe(false);
      expect(abandoned).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(shutdown.closed).toBe(true);
      expect(abandoned.mock.calls).toEqual([[['core.chat.message.send']]]);
      late.reject(new Error('Finally stopped.'));
      await jest.advanceTimersByTimeAsync(5000);
      expect(abandoned).toHaveBeenCalledTimes(1);
    });

    it('aborts every live call and reports once when one settles past the deadline before the timers run', async () => {
      jest.useFakeTimers();
      const late = deferred<never>();
      const signals: AbortSignal[] = [];
      const abandoned = jest.fn();
      const dispatcher = createChatSendDispatcher(
        (_params, context) => {
          signals.push(context.signal);
          return signals.length === 1
            ? late.promise
            : new Promise<never>(() => {});
        },
        { shutdownTimeoutMs: 4000, onShutdownAbandoned: abandoned },
      );
      // `send` observes each rejection itself.
      void send(dispatcher);
      void send(dispatcher);
      await jest.advanceTimersByTimeAsync(0);
      const shutdown = closedFlag(dispatcher);
      // The clock passes the deadline while both shutdown timers are starved.
      const clock = jest
        .spyOn(performance, 'now')
        .mockReturnValue(performance.now() + 5000);
      try {
        late.reject(new Error('Settled late.'));
        // Microtasks only: no timer may run.
        for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
        expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
        expect(shutdown.closed).toBe(true);
        expect(abandoned.mock.calls).toEqual([
          [['core.chat.message.send', 'core.chat.message.send']],
        ]);
      } finally {
        clock.mockRestore();
      }
    });

    it('frees the slot of a deadline-aborted call whose handler never settles, so shutdown drains at once and reports it', async () => {
      jest.useFakeTimers();
      const handlerSignals: AbortSignal[] = [];
      const abandoned = jest.fn();
      const dispatcher = createChatSendDispatcher(
        (_params, context) => {
          handlerSignals.push(context.signal);
          return new Promise<never>(() => {});
        },
        { shutdownTimeoutMs: 60_000, onShutdownAbandoned: abandoned },
      );
      const sent = send(
        dispatcher,
        undefined,
        new Date(Date.now() + 1_000).toISOString(),
      );
      await jest.advanceTimersByTimeAsync(1_000);
      await expect(sent).rejects.toMatchObject({
        payload: { kind: 'deadline_exceeded' },
      });
      expect(handlerSignals.map((signal) => signal.aborted)).toEqual([true]);
      const shutdown = closedFlag(dispatcher);
      await jest.advanceTimersByTimeAsync(0);
      expect(shutdown.closed).toBe(true);
      // Not waited for, but still reported: its handler never stopped.
      expect(abandoned.mock.calls).toEqual([[['core.chat.message.send']]]);
    });

    it('does not report a drained query whose deadline passes during shutdown', async () => {
      jest.useFakeTimers();
      const abandoned = jest.fn();
      const dispatcher = createCanopyDispatcher({
        profile: 'worker',
        definitions: {
          queries: {
            'worker.filesystem.roots.list':
              WORKER_QUERY_DEFINITIONS['worker.filesystem.roots.list'],
          },
          instructions: {},
          streams: {},
        },
        handlers: {
          queries: {
            // Stops on its abort, a little after the deadline answer is due.
            'worker.filesystem.roots.list': (_params, context) =>
              new Promise<never>((_resolve, reject) => {
                context.signal.addEventListener('abort', () => {
                  setTimeout(() => reject(new Error('Stopped.')), 10);
                });
              }),
          },
          instructions: {},
          streams: {},
        },
        drainOnAbort: new Set(['worker.filesystem.roots.list']),
        shutdownTimeoutMs: 60_000,
        onShutdownAbandoned: abandoned,
      });
      const listed = dispatcher.query(
        'worker.filesystem.roots.list',
        rootsParams,
        {
          caller,
          metadata: { deadlineAt: new Date(Date.now() + 1_000).toISOString() },
        },
      );
      listed.catch((): void => undefined);
      await jest.advanceTimersByTimeAsync(0);
      const shutdown = closedFlag(dispatcher);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(shutdown.closed).toBe(false);
      await jest.advanceTimersByTimeAsync(10);
      await expect(listed).rejects.toMatchObject({
        payload: { kind: 'deadline_exceeded' },
      });
      expect(shutdown.closed).toBe(true);
      expect(abandoned).not.toHaveBeenCalled();
    });

    it('keeps a caller-aborted call active, so shutdown waits for its handler to stop', async () => {
      jest.useFakeTimers();
      const late = deferred<never>();
      const abandoned = jest.fn();
      const controller = new AbortController();
      const dispatcher = createChatSendDispatcher(() => late.promise, {
        shutdownTimeoutMs: 4000,
        onShutdownAbandoned: abandoned,
      });
      const sent = send(dispatcher, controller.signal);
      await jest.advanceTimersByTimeAsync(0);
      controller.abort();
      await expect(sent).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      const shutdown = closedFlag(dispatcher);
      await jest.advanceTimersByTimeAsync(1000);
      expect(shutdown.closed).toBe(false);
      late.reject(new Error('Stopped late.'));
      await jest.advanceTimersByTimeAsync(0);
      expect(shutdown.closed).toBe(true);
      expect(abandoned).not.toHaveBeenCalled();
    });
  });

  // CAN-9912: a client branches on kind and code, never on the message, so
  // the refusal of a call the runtime never admitted says so in a code, for
  // the operations whose error schema declares it.
  it('codes the refusal of an instruction it never admitted only where the error schema declares it', async () => {
    // Apply's error schema declares the code; the base payload schema
    // admits any operation code, which is not a declaration.
    const declared =
      CANOPY_INSTRUCTION_DEFINITIONS['core.workspace.repoRules.apply'];
    const undeclared: typeof declared = {
      ...declared,
      error: CanopyErrorPayloadSchema,
    };
    const handler = jest.fn();
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: {},
        instructions: {
          'core.example.declared': declared,
          'core.example.undeclared': undeclared,
        },
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: {
          'core.example.declared': handler,
          'core.example.undeclared': handler,
        },
        streams: {},
      },
    });
    dispatcher.drainInstructions();
    const refusal = (
      name: 'core.example.declared' | 'core.example.undeclared',
    ): Promise<unknown> =>
      Promise.resolve()
        .then(() =>
          // Refused before the params are read.
          dispatcher.instruction(name, {} as never, { caller }),
        )
        .then(
          () => null,
          (error: unknown) => (error as CanopyOperationError).payload,
        );
    expect(await refusal('core.example.declared')).toEqual({
      kind: 'unavailable',
      code: 'core.runtime.notAdmitted',
      message: 'The runtime is unavailable.',
      retry: { kind: 'never' },
    });
    expect(await refusal('core.example.undeclared')).toEqual({
      kind: 'unavailable',
      message: 'The runtime is unavailable.',
      retry: { kind: 'never' },
    });
    expect(handler).not.toHaveBeenCalled();
    await dispatcher.shutdown();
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

describe('cloud speech availability through the core boundary (CAN-9879)', () => {
  it('requires the voice read grant before asking the host, without touching local speech files', async () => {
    const available = jest.fn(() => Promise.resolve(true));
    const unexpectedModelAccess = (): never => {
      throw new Error('Availability must not access the local model store');
    };
    const voice = createCoreVoiceHandlers(
      {
        supported: unexpectedModelAccess,
        sourceConfigured: unexpectedModelAccess,
        isInstalled: unexpectedModelAccess,
        installedModelIds: unexpectedModelAccess,
        storedModelIds: unexpectedModelAccess,
        install: unexpectedModelAccess,
        remove: unexpectedModelAccess,
      },
      { cloudSpeechAvailable: available },
    );
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: canopyCore.VOICE_QUERY_DEFINITIONS,
        instructions: {},
        streams: {},
      },
      handlers: { queries: voice.queries, instructions: {}, streams: {} },
    });
    const method = 'core.voice.speech.availability.get';
    await expect(
      dispatcher.query(method, {}, { caller }),
    ).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    expect(available).not.toHaveBeenCalled();
    await expect(
      dispatcher.query(
        method,
        {},
        {
          caller: { ...caller, grants: ['core.voice.read'] },
        },
      ),
    ).resolves.toEqual({ available: true });
    expect(available).toHaveBeenCalledTimes(1);
    await dispatcher.shutdown();
  });
});

describe('speech model status while an install finishes (CAN-9909)', () => {
  it('answers installed, never notInstalled, for a status read the install commits under', async () => {
    let installedId: string | null = null;
    const download = deferred<void>();
    const heldRead = deferred<void>();
    let holdNextRead = false;
    const host: CoreDictationHost = {
      supported: () => true,
      sourceConfigured: () => true,
      isInstalled: async (entry) => {
        const answer = installedId === entry.id;
        if (holdNextRead) {
          holdNextRead = false;
          await heldRead.promise;
        }
        return answer;
      },
      installedModelIds: () =>
        Promise.resolve(installedId ? [installedId] : []),
      storedModelIds: () => Promise.resolve(installedId ? [installedId] : []),
      install: async (entry) => {
        await download.promise;
        installedId = entry.id;
      },
      remove: () => Promise.resolve(),
    };
    const dictation = createCoreDictationHandlers(host);
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: canopyCore.DICTATION_QUERY_DEFINITIONS,
        instructions: canopyCore.DICTATION_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: dictation.queries,
        instructions: dictation.instructions,
        streams: {},
      },
    });
    const settings = {
      caller: {
        ...caller,
        grants: [
          canopyCore.DICTATION_GRANTS.read,
          canopyCore.DICTATION_GRANTS.write,
        ],
      },
    };
    await expect(
      dispatcher.instruction(
        'core.dictation.model.install',
        { trigger: 'user' },
        settings,
      ),
    ).resolves.toMatchObject({ state: 'downloading' });

    // Settings polls: the read sees the model missing, then waits while the
    // install verifies, commits its marker and clears its job.
    holdNextRead = true;
    const polled = dispatcher.query(
      'core.dictation.model.status.get',
      {},
      settings,
    );
    download.resolve();
    await dictation.idle();
    heldRead.resolve();

    await expect(polled).resolves.toMatchObject({
      state: 'installed',
      progress: null,
      failure: null,
      extraFilesStored: false,
    });
    await dispatcher.shutdown();
  });
});

describe('local Collection store access checks (CAN-9911 T02)', () => {
  const storeCaller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:collection-store',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: [canopyCore.CATALOG_COLLECTION_STORE_GRANT],
  };

  const storeDefinitions = {
    queries: canopyCore.CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
    instructions:
      canopyCore.CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
    streams: {},
  } as const;

  const ID_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const ID_B = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
  const ID_C = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

  function prepared(
    id: string,
    revision: string | undefined,
    extra: Partial<canopyCore.CatalogCollectionStoreConfig> = {},
  ): canopyCore.CatalogCollectionStoreConfig {
    return {
      ...(revision === undefined ? {} : { revision }),
      id,
      name: 'Team kit',
      description: '',
      skills: [{ sourceId: 'builtin:app', skillName: 'review' }],
      plugins: [],
      mcpServers: [],
      updatedAt: '2026-12-11T10:00:00.000Z',
      ...extra,
    };
  }

  function makeStoreHarness(
    dataRoot: string,
    overrides: Partial<Omit<CollectionStoreOptions, 'dataRoot'>> = {},
  ): {
    store: ReturnType<typeof createCollectionStore>;
    handlers: ReturnType<typeof createCoreCollectionStoreHandlers>;
    dispatcher: CanopyDispatcher<
      typeof canopyCore.CORE_CATALOG_COLLECTION_STORE_QUERY_DEFINITIONS,
      typeof canopyCore.CORE_CATALOG_COLLECTION_STORE_INSTRUCTION_DEFINITIONS,
      Record<never, never>
    >;
  } {
    const store = createCollectionStore({
      dataRoot,
      platform: overrides.platform ?? {
        flushDirectory: (): Promise<undefined> => Promise.resolve(undefined),
      },
      ...(overrides.warn ? { warn: overrides.warn } : {}),
      ...(overrides.now ? { now: overrides.now } : {}),
    });
    const handlers = createCoreCollectionStoreHandlers(store);
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: storeDefinitions,
      handlers: {
        queries: handlers.queries,
        instructions: handlers.instructions,
        streams: {},
      },
    });
    return { store, handlers, dispatcher };
  }

  async function snapshotDir(
    directory: string,
  ): Promise<Array<[string, string]>> {
    const names = (await readdir(directory).catch((): string[] => [])).sort();
    const entries: Array<[string, string]> = [];
    for (const name of names) {
      const content = await readFile(join(directory, name), 'utf8').catch(
        () => '<non-file>',
      );
      entries.push([name, content]);
    }
    return entries;
  }

  it('refuses callers without core.catalog.collection.store across all four operations without writing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    const { dispatcher } = makeStoreHarness(root);
    try {
      await dispatcher.instruction(
        'core.catalog.collection.save',
        {
          kind: 'write',
          collection: prepared(ID_A, 'rev-1'),
          expected: { kind: 'absent' },
        },
        { caller: storeCaller },
      );
      const collectionsDir = join(root, 'collections');
      const before = await snapshotDir(collectionsDir);

      const remote = {
        remoteId: 'share-1',
        contentHash: 'h',
        shareScope: 'private' as const,
        sharedAt: '2026-12-11T10:00:00.000Z',
      };

      const unauthorizedCallers: readonly CanopyCallerDescriptor[] = [
        { ...storeCaller, grants: [] },
        { ...storeCaller, grants: ['worker.filesystem.read'] },
      ];
      for (const unauthorized of unauthorizedCallers) {
        await expect(
          dispatcher.query(
            'core.catalog.collection.index.get',
            { view: 'listed' },
            { caller: unauthorized },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.query(
            'core.catalog.collection.get',
            { id: ID_A, read: 'config' },
            { caller: unauthorized },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.save',
            {
              kind: 'write',
              collection: prepared(ID_B, 'rev-1'),
              expected: { kind: 'absent' },
            },
            { caller: unauthorized },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.save',
            { kind: 'remoteSet', id: ID_A, remote },
            { caller: unauthorized },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.save',
            { kind: 'remoteClear', remoteId: 'share-1' },
            { caller: unauthorized },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.delete',
            { kind: 'delete', id: ID_A, expected: { kind: 'any' } },
            { caller: unauthorized },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.delete',
            { kind: 'corrupt', id: ID_A, storedBytesHash: '0'.repeat(64) },
            { caller: unauthorized },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.delete',
            { kind: 'rollback', id: ID_A, acceptedRevisions: ['rev-1'] },
            { caller: unauthorized },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      }

      expect(await snapshotDir(collectionsDir)).toEqual(before);
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses path-like and unsafe collection ids across dispatcher, handlers, and store without writing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    const { store, handlers, dispatcher } = makeStoreHarness(root);
    try {
      const sentinelPath = join(root, 'outside.json');
      await writeFile(sentinelPath, '{"sentinel":true}');
      const badIds = ['../outside', 'foo/bar', 'UPPER-CASE', ''];
      const remote = {
        remoteId: 'share-1',
        contentHash: 'h',
        shareScope: 'private' as const,
        sharedAt: '2026-12-11T10:00:00.000Z',
      };

      for (const badId of badIds) {
        await expect(
          dispatcher.query(
            'core.catalog.collection.get',
            { id: badId, read: 'config' },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await expect(
          dispatcher.query(
            'core.catalog.collection.get',
            { id: badId, read: 'bytesState' },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.save',
            {
              kind: 'write',
              collection: prepared(badId, 'rev-1'),
              expected: { kind: 'absent' },
            },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.save',
            { kind: 'remoteSet', id: badId, remote },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.delete',
            { kind: 'delete', id: badId, expected: { kind: 'any' } },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.delete',
            { kind: 'corrupt', id: badId, storedBytesHash: '0'.repeat(64) },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.delete',
            { kind: 'rollback', id: badId, acceptedRevisions: ['rev-1'] },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      }

      // Direct store & handler calls prove defense-in-depth assertSafeId and
      // CollectionStoreRefusal('invalid') -> core.catalog.collectionStore.invalid mapping.
      const handlerContext: CanopyHandlerContext = {
        requestId: 'req-unsafe-id',
        caller: storeCaller,
        metadata: {},
        signal: new AbortController().signal,
      };
      const directInvocations: ReadonlyArray<() => Promise<unknown>> = [
        () => store.readConfig('../outside', true),
        () => store.readBytesState('../outside'),
        () => store.write(prepared('../outside', 'rev-1'), { kind: 'absent' }),
        () => store.setRemote('../outside', remote),
        () => store.delete('../outside', { kind: 'any' }),
        () => store.deleteCorrupt('../outside', '0'.repeat(64)),
        () => store.rollback('../outside', ['rev-1']),
      ];
      for (const invoke of directInvocations) {
        const directErr = await invoke().catch((error: unknown) => error);
        expect(directErr).toBeInstanceOf(CollectionStoreRefusal);
        expect(directErr).toMatchObject({
          code: 'invalid',
          message: 'Invalid Collection id: ../outside',
        });
      }

      await expect(
        handlers.queries['core.catalog.collection.get'](
          { id: '../outside', read: 'config' },
          handlerContext,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.catalog.collectionStore.invalid',
          message: 'Invalid Collection id: ../outside',
          retry: { kind: 'never' },
        },
      });
      await expect(
        handlers.instructions['core.catalog.collection.save'](
          {
            kind: 'write',
            collection: prepared('../outside', 'rev-1'),
            expected: { kind: 'absent' },
          },
          handlerContext,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.catalog.collectionStore.invalid',
          retry: { kind: 'never' },
        },
      });
      await expect(
        handlers.instructions['core.catalog.collection.delete'](
          { kind: 'delete', id: '../outside', expected: { kind: 'any' } },
          handlerContext,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.catalog.collectionStore.invalid',
          retry: { kind: 'never' },
        },
      });

      expect(await snapshotDir(join(root, 'collections'))).toEqual([]);
      expect(await readFile(sentinelPath, 'utf8')).toBe('{"sentinel":true}');
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses invalid collection payloads, unsafe MCP server refs, and same-revision reuse without writing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    const { dispatcher } = makeStoreHarness(root);
    try {
      const collectionsDir = join(root, 'collections');
      // Blank / whitespace-only names pass protocol TextSchema and must be refused by the store.
      for (const badName of ['', '   \t\n  ']) {
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.save',
            {
              kind: 'write',
              collection: prepared(ID_A, 'rev-1', { name: badName }),
              expected: { kind: 'absent' },
            },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'invalid_argument',
            code: 'core.catalog.collectionStore.invalid',
            message: 'Collection name is required',
            retry: { kind: 'never' },
          },
        });
      }

      // Missing revision passes optional protocol field and must be refused by assertPreparedCollection.
      await expect(
        dispatcher.instruction(
          'core.catalog.collection.save',
          {
            kind: 'write',
            collection: prepared(ID_A, undefined),
            expected: { kind: 'absent' },
          },
          { caller: storeCaller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.catalog.collectionStore.invalid',
          message: 'Invalid Collection config',
          retry: { kind: 'never' },
        },
      });

      // Path-like MCP serverId / configId pass protocol RefFieldSchema and must be refused by SAFE_ID_RE.
      for (const badMcp of [
        { serverId: '../evil', configId: 'a1' },
        { serverId: 'a1', configId: 'bad/id' },
        { serverId: 'UPPER', configId: 'a1' },
      ]) {
        await expect(
          dispatcher.instruction(
            'core.catalog.collection.save',
            {
              kind: 'write',
              collection: prepared(ID_A, 'rev-1', { mcpServers: [badMcp] }),
              expected: { kind: 'absent' },
            },
            { caller: storeCaller },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'invalid_argument',
            code: 'core.catalog.collectionStore.invalid',
            message: 'Invalid MCP server reference in Collection',
            retry: { kind: 'never' },
          },
        });
      }

      // Direct assertPreparedCollection defense-in-depth for malformed skill and plugin refs.
      expect(() => {
        Reflect.apply(assertPreparedCollection, undefined, [
          { ...prepared(ID_A, 'rev-1'), skills: [{ sourceId: 123 }] },
        ]);
      }).toThrow('Invalid skill reference in Collection');
      expect(() => {
        Reflect.apply(assertPreparedCollection, undefined, [
          { ...prepared(ID_A, 'rev-1'), plugins: [{ marketplaceId: null }] },
        ]);
      }).toThrow('Invalid plugin reference in Collection');

      expect(await snapshotDir(collectionsDir)).toEqual([]);

      // Seed a valid collection, then verify same-revision reuse is refused without modifying disk.
      await dispatcher.instruction(
        'core.catalog.collection.save',
        {
          kind: 'write',
          collection: prepared(ID_A, 'rev-1'),
          expected: { kind: 'absent' },
        },
        { caller: storeCaller },
      );
      const before = await snapshotDir(collectionsDir);

      await expect(
        dispatcher.instruction(
          'core.catalog.collection.save',
          {
            kind: 'write',
            collection: prepared(ID_A, 'rev-1', { name: 'Reused revision' }),
            expected: { kind: 'revision', revision: 'rev-1' },
          },
          { caller: storeCaller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.catalog.collectionStore.invalid',
          message: 'A save must carry a new revision.',
          retry: { kind: 'never' },
        },
      });
      expect(await snapshotDir(collectionsDir)).toEqual(before);
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a revision-guarded delete of a missing collection with notFound without writing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    const { dispatcher } = makeStoreHarness(root);
    try {
      await dispatcher.instruction(
        'core.catalog.collection.save',
        {
          kind: 'write',
          collection: prepared(ID_A, 'rev-1'),
          expected: { kind: 'absent' },
        },
        { caller: storeCaller },
      );
      const collectionsDir = join(root, 'collections');
      const before = await snapshotDir(collectionsDir);

      await expect(
        dispatcher.instruction(
          'core.catalog.collection.delete',
          {
            kind: 'delete',
            id: ID_B,
            expected: { kind: 'revision', revision: 'rev-1' },
          },
          { caller: storeCaller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.catalog.collectionStore.notFound',
          message: 'Collection not found.',
          retry: { kind: 'never' },
        },
      });
      expect(await snapshotDir(collectionsDir)).toEqual(before);
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skips out-of-root and mismatched-id legacy bundles during migration without writing them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    const warnings: string[] = [];
    const { dispatcher } = makeStoreHarness(root, {
      warn: (message) => warnings.push(message),
    });
    try {
      const bundlesDir = join(root, 'bundles');
      await mkdir(bundlesDir, { recursive: true });
      const bundlesIndex = JSON.stringify({
        version: 1,
        bundles: [{ id: '../outside' }, { id: ID_B }, { id: ID_A }],
      });
      const mismatchedBundle = JSON.stringify({
        version: 1,
        bundle: {
          id: ID_C,
          name: 'Foreign id bundle',
          skills: [],
          plugins: [],
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      });
      const validBundle = JSON.stringify({
        version: 1,
        bundle: {
          id: ID_A,
          name: 'Valid bundle',
          skills: [{ sourceId: 's', skillName: 'k' }],
          plugins: [],
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      });
      await writeFile(join(bundlesDir, 'index.json'), bundlesIndex);
      await writeFile(
        join(bundlesDir, `bundle-${ID_B}.json`),
        mismatchedBundle,
      );
      await writeFile(join(bundlesDir, `bundle-${ID_A}.json`), validBundle);
      // An orphan whose Collection file name would be too long (ENAMETOOLONG).
      await writeFile(join(bundlesDir, `bundle-${'f'.repeat(240)}.json`), '{}');

      const listed = await dispatcher.query(
        'core.catalog.collection.index.get',
        { view: 'listed' },
        { caller: storeCaller },
      );
      expect(listed.index.collections.map((row) => row.id)).toEqual([ID_A]);
      expect((await readdir(join(root, 'collections'))).sort()).toEqual([
        `collection-${ID_A}.json`,
        'index.json',
      ]);
      expect(warnings.some((w) => w.includes('Invalid bundle id'))).toBe(true);
      expect(
        warnings.some((w) => w.includes(`Invalid bundle config for ${ID_B}`)),
      ).toBe(true);
      // Legacy bundles stay byte-for-byte untouched.
      expect(await readFile(join(bundlesDir, 'index.json'), 'utf8')).toBe(
        bundlesIndex,
      );
      expect(
        await readFile(join(bundlesDir, `bundle-${ID_B}.json`), 'utf8'),
      ).toBe(mismatchedBundle);
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('converts a legacy bundle file its valid legacy index does not list', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    const { dispatcher } = makeStoreHarness(root);
    try {
      const bundlesDir = join(root, 'bundles');
      await mkdir(bundlesDir, { recursive: true });
      // The legacy writer saved a bundle before listing it in the index.
      await writeFile(
        join(bundlesDir, 'index.json'),
        JSON.stringify({ version: 1, bundles: [] }),
      );
      await writeFile(
        join(bundlesDir, `bundle-${ID_A}.json`),
        JSON.stringify({
          version: 1,
          bundle: {
            id: ID_A,
            name: 'Unlisted bundle',
            skills: [],
            plugins: [],
            updatedAt: '2026-01-02T00:00:00.000Z',
          },
        }),
      );
      for (const attempt of ['first read', 'retry']) {
        const read = await dispatcher.query(
          'core.catalog.collection.get',
          { id: ID_A, read: 'config' },
          { caller: storeCaller },
        );
        expect({ attempt, read }).toMatchObject({
          attempt,
          read: { status: 'found', collection: { name: 'Unlisted bundle' } },
        });
      }
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('ignores non-matching filenames and configs whose internal id mismatches the filename during reconcile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    const { dispatcher } = makeStoreHarness(root);
    try {
      const collectionsDir = join(root, 'collections');
      await mkdir(collectionsDir, { recursive: true });
      await writeFile(
        join(collectionsDir, `collection-${ID_A}.json`),
        JSON.stringify({ version: 2, collection: prepared(ID_A, 'rev-1') }),
      );
      // Spoofed file whose stored collection.id belongs to another id (ID_C).
      const spoofedBytes = JSON.stringify({
        version: 2,
        collection: prepared(ID_C, 'rev-foreign'),
      });
      await writeFile(
        join(collectionsDir, `collection-${ID_B}.json`),
        spoofedBytes,
      );
      // Stray non-matching filenames under collections/.
      await writeFile(
        join(collectionsDir, 'collection-UPPERCASE.json'),
        JSON.stringify({ version: 2, collection: prepared(ID_A, 'rev-2') }),
      );
      await writeFile(join(collectionsDir, 'notes.json'), '{"ignored":true}');

      const listed = await dispatcher.query(
        'core.catalog.collection.index.get',
        { view: 'listed' },
        { caller: storeCaller },
      );
      expect(listed.index.collections.map((row) => row.id)).toEqual([ID_A]);
      expect(
        await readFile(join(collectionsDir, `collection-${ID_B}.json`), 'utf8'),
      ).toBe(spoofedBytes);
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses listed index reads with indexRebuilding while a rebuild is incomplete while allowing view=all', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    const { dispatcher } = makeStoreHarness(root);
    try {
      const collectionsDir = join(root, 'collections');
      await mkdir(collectionsDir, { recursive: true });
      await writeFile(
        join(collectionsDir, `collection-${ID_A}.json`),
        JSON.stringify({ version: 2, collection: prepared(ID_A, 'rev-1') }),
      );
      // A directory at a config path produces EISDIR deterministically across OSes and privileges.
      const unreadablePath = join(collectionsDir, `collection-${ID_B}.json`);
      await mkdir(unreadablePath);
      await writeFile(join(collectionsDir, 'index.json'), '{ not json');

      // First listed read sets the damaged index aside and fails with unavailable (scrubbed).
      const firstErr = await dispatcher
        .query(
          'core.catalog.collection.index.get',
          { view: 'listed' },
          { caller: storeCaller },
        )
        .catch((error: unknown) => error);
      expect(firstErr).toBeInstanceOf(CanopyOperationError);
      expect(firstErr).toMatchObject({
        payload: {
          kind: 'unavailable',
          message: 'The collection store could not be read. Try again.',
          retry: { kind: 'same_request' },
        },
      });
      expect(firstErr instanceof Error ? firstErr.message : '').not.toContain(
        root,
      );

      // Subsequent listed read refuses with failed_precondition / indexRebuilding.
      await expect(
        dispatcher.query(
          'core.catalog.collection.index.get',
          { view: 'listed' },
          { caller: storeCaller },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.catalog.collectionStore.indexRebuilding',
          retry: { kind: 'never' },
        },
      });

      // Provenance reads (view: 'all') continue to answer the readable rows.
      const allView = await dispatcher.query(
        'core.catalog.collection.index.get',
        { view: 'all' },
        { caller: storeCaller },
      );
      expect(allView.index.collections.map((row) => row.id)).toEqual([ID_A]);

      // Corrupt delete refuses to remove an unreadable (EISDIR) entry.
      expect(
        await dispatcher.instruction(
          'core.catalog.collection.delete',
          { kind: 'corrupt', id: ID_B, storedBytesHash: '0'.repeat(64) },
          { caller: storeCaller },
        ),
      ).toMatchObject({
        kind: 'corrupt',
        outcome: 'unreadable',
        sharedSource: null,
      });

      // Removing the unreadable entry lets the next listed read finish rebuilding.
      await rm(unreadablePath, { recursive: true, force: true });
      const recovered = await dispatcher.query(
        'core.catalog.collection.index.get',
        { view: 'listed' },
        { caller: storeCaller },
      );
      expect(recovered.index.collections.map((row) => row.id)).toEqual([ID_A]);
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scrubs host paths from non-refusal I/O failures on queries and instructions and rolls back failed writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'core-collection-store-'));
    let failNextFlush = false;
    const { dispatcher } = makeStoreHarness(root, {
      platform: {
        flushDirectory: () => {
          if (failNextFlush) {
            failNextFlush = false;
            return Promise.reject(
              new Error(`EIO flushing ${join(root, 'collections')}`),
            );
          }
          return Promise.resolve(undefined);
        },
      },
    });
    try {
      const collectionsDir = join(root, 'collections');
      // Seed one valid collection, then trigger an I/O failure on a write.
      await dispatcher.instruction(
        'core.catalog.collection.save',
        {
          kind: 'write',
          collection: prepared(ID_A, 'rev-1'),
          expected: { kind: 'absent' },
        },
        { caller: storeCaller },
      );
      const before = await snapshotDir(collectionsDir);

      failNextFlush = true;
      const writeErr = await dispatcher
        .instruction(
          'core.catalog.collection.save',
          {
            kind: 'write',
            collection: prepared(ID_B, 'rev-1'),
            expected: { kind: 'absent' },
          },
          { caller: storeCaller },
        )
        .catch((error: unknown) => error);
      expect(writeErr).toBeInstanceOf(CanopyOperationError);
      expect(writeErr).toMatchObject({
        payload: {
          kind: 'unavailable',
          message: 'The collection store could not be written.',
          retry: { kind: 'never' },
        },
      });
      expect(writeErr instanceof Error ? writeErr.message : '').not.toContain(
        root,
      );
      // Rollback removed the unindexed config and restored index.json.
      expect(await snapshotDir(collectionsDir)).toEqual(before);

      // Query I/O failure (index.json replaced with a directory -> EISDIR containing host path).
      await rm(join(collectionsDir, 'index.json'));
      await mkdir(join(collectionsDir, 'index.json'));
      const readErr = await dispatcher
        .query(
          'core.catalog.collection.index.get',
          { view: 'listed' },
          { caller: storeCaller },
        )
        .catch((error: unknown) => error);
      expect(readErr).toBeInstanceOf(CanopyOperationError);
      expect(readErr).toMatchObject({
        payload: {
          kind: 'unavailable',
          message: 'The collection store could not be read. Try again.',
          retry: { kind: 'same_request' },
        },
      });
      expect(readErr instanceof Error ? readErr.message : '').not.toContain(
        root,
      );
    } finally {
      await dispatcher.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('work entry auto-delete codecs', () => {
  const C = autoDeleteCodecs;
  const ISO = '2026-12-19T01:00:00.000Z';
  const SHA1 = 'a'.repeat(40);
  const SHA256 = '0123456789abcdef'.repeat(4);
  const base = {
    targetKind: 'worktree' as const,
    mode: 'archive' as const,
    teardown: 'error' as const,
    unmergedLocalBranchDelete: 'ask' as const,
    state: 'armed' as const,
    armedAt: ISO,
    identity: { createdAt: ISO },
  };
  type MA = Extract<autoDeleteCodecs.AutoDeleteArm, { mergedHead: string }>;
  const mArm = (o: Partial<MA> = {}): MA => ({
    ...base,
    targetId: 'wt-1',
    mergedHead: SHA1,
    ...o,
  });
  const cArm = (targetId = 'wt-chat'): autoDeleteCodecs.AutoDeleteArm => ({
    ...base,
    targetId,
    armedBy: { chatId: 'chat-1' },
  });

  it('projects v1 arms, enforces XOR origin, and preserves legacy oversize arms', () => {
    const raw = {
      ...cArm(),
      extra: 1,
      identity: { createdAt: ISO, extra: true },
      armedBy: { chatId: 'chat-1', extra: 'x' },
      forceBranchPins: [{ repoId: 'r1', branchName: null, extra: 2 }],
    };
    const pin = { repoId: 'r1', branchName: null };
    expect(C.decodeDiskArm(raw)).toEqual({ ...cArm(), forceBranchPins: [pin] });
    for (const bad of [
      { ...mArm(), armedBy: { chatId: 'c1' } },
      { ...mArm(), armedBy: 'bad' },
      { ...mArm(), mergedHead: undefined },
      { ...mArm(), targetId: '../bad' },
    ]) {
      expect(C.decodeDiskArm(bad)).toBeNull();
      expect(C.isValidLegacyV1DiskArm(bad)).toBe(false);
    }
    const pins: autoDeleteCodecs.LegacyV1DiskArm = {
      ...mArm({ targetId: 'wt-pins', mergedHead: SHA256 }),
      forceBranchPins: Array.from({ length: 260 }, (_, i) => ({
        repoId: `r-${i}`,
        branchName: 'main',
      })),
    };
    const longId = mArm({ targetId: `wt-${'a'.repeat(520)}` });
    const file = C.decodeDiskArmsFile({
      version: 1,
      arms: [mArm(), pins, longId, { targetId: 'bad' }],
    });
    expect(file.arms).toEqual([mArm()]);
    expect(C.legacyOversizeSummary(new Map())).toBeUndefined();
    const sum = C.legacyOversizeSummary(file.preserved);
    expect(sum).toEqual({ count: 2, targetIds: ['wt-pins'] });
    const kept = C.mergeWithPreserved([mArm()], file.preserved, 'wt-pins');
    expect(kept).toEqual([longId, mArm()]);
  });

  it('enforces exact 4-segment merge keys, derives legacy keys, and decodes archive records', () => {
    const validKey = C.isValidAutoDeleteMergeKeyForTarget;
    const decArch = C.decodeDiskArchiveOnMergeRecords;
    const derive = C.deriveMergedArmKey;
    const arm = mArm();
    const key = C.formatAutoDeleteMergeKey('ws-1', 'wt-1', ISO, SHA1);
    const parsed = C.parseAutoDeleteMergeKey(key);
    expect(parsed).toEqual({
      workspaceId: 'ws-1',
      targetId: 'wt-1',
      createdAt: ISO,
      mergedHead: SHA1,
    });
    expect(validKey('ws-1', 'wt-1', key, arm)).toBe(true);
    expect(validKey('ws-1', 'wt-1', `ws-1/wt-1/${ISO}/${SHA256}`)).toBe(true);
    for (const [k, a] of [
      [`ws-1/wt-1/extra/${ISO}/${SHA1}`, arm],
      [`ws-1/wt-1/2026-12-20T01:00:00.000Z/${SHA1}`, arm],
      [`ws-1/wt-1/2026-02-30T01:00:00.000Z/${SHA1}`, undefined],
      [`ws-1/wt-1/${ISO}/DEAD`, undefined],
      [key, cArm('wt-1')],
      [key, mArm({ targetId: 'wt-other' })],
    ] as const) {
      expect(validKey('ws-1', 'wt-1', k, a)).toBe(false);
    }
    expect(derive('ws-1', cArm())).toBeNull();
    const lid = `wt-${'b'.repeat(600)}`;
    const lArm = mArm({ targetId: lid, mergedHead: SHA256 });
    expect(derive('ws-1', lArm)).toBe(`ws-1/${lid}/${ISO}/${SHA256}`);
    const oArm = mArm({ targetId: `wt-${'c'.repeat(2_048)}` });
    expect(derive('ws-1', oArm)).toBeNull();
    const rec = decArch({ version: 1, since: ISO, handled: [key], extra: 1 });
    expect(rec).toEqual({ version: 1, since: ISO, handled: [key] });
    const warnings: string[] = [];
    const over = Array.from({ length: 50_001 }, () => key);
    const warn = (m: string): number => warnings.push(m);
    expect(decArch({ version: 1, since: ISO, handled: over }, warn)).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(decArch({ version: 2, since: ISO, handled: [] })).toBeNull();
  });
});

describe('work entry auto-delete store', () => {
  const S = autoDeleteStore;
  const [ISO, off] = ['2026-12-19T01:00:00.000Z', '2026-12-19T01:00:00+01:00'];
  const [MIN, can] = ['2026-12-19T01:00Z', 'cancelledBeforeCommit'];
  const CID = '11111111-1111-4111-8111-111111111111';
  const [H1, H2, W] = ['1'.repeat(40), '2'.repeat(40), { workspaceId: 'ws-1' }];
  type A = autoDeleteCodecs.AutoDeleteArm;
  type CA = Extract<A, { armedBy: object }>;
  type St = autoDeleteStore.WorkEntryAutoDeleteStore;
  type Dep = Partial<autoDeleteStore.AutoDeleteStoreDeps>;
  type P = Promise<unknown>;
  const u = { targetKind: 'worktree', mode: 'delete', state: 'armed' } as const;
  const u1 = { teardown: 'error', unmergedLocalBranchDelete: 'ask' } as const;
  const b = { ...u, ...u1, armedAt: ISO, identity: { createdAt: ISO } };
  const ch = { ...b, armedBy: { chatId: 'c1' } };
  const m = (t: string, h: string): A => ({ ...b, targetId: t, mergedHead: h });
  const c = (t: string, o?: Partial<CA>): CA => ({ ...ch, targetId: t, ...o });
  const rej = async (p: P, x: string): P =>
    expect(await p.catch((e: unknown) => JSON.stringify(e))).toContain(x);
  const wr = (f: string, v: unknown): P => writeFile(f, JSON.stringify(v));
  const k = (t: string, h: string): string => `ws-1/${t}/${ISO}/${h}`;
  const sn = (a: string, x: string): Promise<[string, string]> =>
    Promise.all([readFile(a, 'utf8'), readFile(x, 'utf8')]);
  const withS = async (
    fn: (st: St, aF: string, f: string) => P,
    o?: (aF: string, get: () => St) => Dep,
  ): Promise<void> => {
    const r = await mkdtemp(join(tmpdir(), 'canopy-ad-s4a-'));
    const aF = join(r, 'archive-on-merge.json');
    const f = join(r, 'workspaces', 'ws-1', 'work-entry-auto-delete.json');
    const st: St = S.createWorkEntryAutoDeleteStore({
      dataRoot: r,
      platform: process.platform,
      guardBotStorage: () => Promise.resolve(),
      warn: () => undefined,
      ...o?.(aF, () => st),
    });
    try {
      await fn(st, aF, f);
    } finally {
      await rm(r, { recursive: true, force: true });
    }
  };
  it('runs queue, cancel, bots, UTC, Imp #2(a), caps, resolve', async () => {
    const hold = Promise.withResolvers<void>();
    let [n, last] = [0, ''];
    const opt = (_aF: string, get: () => St): Dep => ({
      guardBotStorage: (w, t) => {
        last = `${w}:${t[0]}`;
        if (w === 'bad-bot') throw new Error('off');
        return Promise.resolve();
      },
      renameFile: async (a, to) => {
        if (++n === 1) await hold.promise;
        await rename(a, to);
        if (n === 5) get().cancel({ requestId: 'r-post' });
      },
    });
    await withS(async (st, aF, f) => {
      const up = (w: string, t: string, arm: A, requestId?: string): P =>
        st.set({ mode: 'upsert', workspaceId: w, targetId: t, arm, requestId });
      const cn = (id: string): boolean =>
        st.cancel({ requestId: id }).cancelled;
      const rd = (): Promise<string> => readFile(aF, 'utf8');
      const p1 = up('ws-1', 't1', c('t1'), 'r1');
      const p2 = up('ws-1', 't2', c('t2'), 'r2');
      const [lp, c2] = [st.list(W), cn('r2')];
      await rej(up('ws-1', 'tx', c('tx'), 'r1'), 'invalid_argument');
      hold.resolve();
      await Promise.all([p1, rej(p2, can)]);
      expect([c2, (await lp).arms.length, cn('rp')]).toEqual([true, 1, false]);
      await rej(st.disarm({ ...W, targetId: 't1', requestId: 'rp' }), can);
      for (let i = 0; i < 1_024; i++) cn(`k${i}`);
      await up('bot--0123456789abcdefghjkmnpqrs', 'tb', c('tb'));
      expect(S.isStrictUtcAutoDeleteMergeKey(`w/t/${off}/${H1}`)).toBe(false);
      expect(cn('k0') && cn('k1') && /app-workspaces/.test(last)).toBe(true);
      const z = (j: number): string => `${ISO.slice(0, -1)}${'0'.repeat(j)}Z`;
      const a: unknown[] = [m('t1', H1), m('t2', H2)];
      a.push({ ...m('l1', H1), armedAt: z(45) });
      a.push({ ...m('l3', H1), identity: { createdAt: z(2_020) } });
      a.push({ ...m('m1', H1), armedAt: MIN, identity: { createdAt: MIN } });
      await wr(f, { version: 1, arms: a });
      const [kB, dB] = ['keep-branch', 'delete-branch'] as const;
      const aw = { state: 'awaiting-branch-confirmation' as const };
      const r0 = [m('t1', H1), c('l1'), c('b2', { ...aw, branchAnswer: kB })];
      r0.push(c('b1', { ...aw, confirmationId: CID }));
      await st.set({ mode: 'replace-workspace', ...W, arms: r0 });
      expect(await rd()).toContain(JSON.stringify([k('t2', H2), k('l1', H1)]));
      await rej(st.disarm({ ...W, targetId: 'l3' }), 'failed_precondition');
      const d = await st.disarm({ ...W, targetId: 'm1', requestId: 'r-post' });
      expect(await rd()).toContain(`ws-1/m1/${MIN}/${H1}`);
      for (const [targetId, answer, confirmationId, exp] of [
        ['b1', kB, CID.replace(/1/g, '2'), { legacyReset: false }],
        ['b2', kB, CID, { legacyReset: true }],
        ['b1', dB, CID, { status: 'resolved', arm: { branchAnswer: dB } }],
      ] as const) {
        const p = { ...W, targetId, answer, confirmationId };
        expect(await st.resolveBranch(p)).toMatchObject(exp);
      }
      const x = (await st.list(W)).arms.find((y) => y.targetId === 'b2');
      expect(x?.state === 'armed' && !x.branchAnswer && d.disarmed).toBe(true);
      const sCap = await sn(aF, f);
      const tenK = Array.from({ length: 10_000 }, (_, i) => c(`u-${i}`));
      const rep = st.set({ mode: 'replace-workspace', ...W, arms: tenK });
      await rej(rep, 'invalid_argument');
      expect(await sn(aF, f)).toEqual(sCap);
      await wr(aF, { version: 1, since: ISO, handled: Array<null>(50_001) });
      const s50 = await sn(aF, f);
      await rej(st.disarm({ ...W, targetId: 't1' }), 'handledMergeLimit');
      expect(await sn(aF, f)).toEqual(s50);
      await wr(f, { version: 1, arms: Array<null>(10_001) });
      await rej(st.list(W), 'failed_precondition');
      const bl = st.list({ workspaceId: 'bad-bot', checkBotStorage: true });
      await rej(bl, 'botStorageUnavailable');
    }, opt);
  });

  it('fails closed on oversized v1 archive key', async () =>
    withS(async (st, aF, f) => {
      await st.set({ mode: 'upsert', ...W, targetId: 't1', arm: m('t1', H1) });
      const handled = [k('old', H2), 'k'.repeat(2_049)];
      await wr(aF, { version: 1, since: ISO, handled });
      const before = await sn(aF, f);
      await rej(st.disarm({ ...W, targetId: 't1' }), 'failed_precondition');
      expect(await sn(aF, f)).toEqual(before);
    }));

  it('revalidates lease after archive commit', async () => {
    let rev = false;
    const ac = new AbortController();
    const tL = (): void => {
      if (rev) throw new Error('lost');
    };
    const sL = (): void => (rev ? ac.abort() : undefined);
    const opt = (aF: string): Dep => ({
      renameFile: async (a, to) => {
        await rename(a, to);
        if (to === aF) rev = true;
      },
    });
    await withS(async (st, aF) => {
      const arms = [m('t1', H1), m('t2', H2)];
      await st.set({ mode: 'replace-workspace', ...W, arms });
      const d1 = st.disarm({ ...W, targetId: 't1' }, { checkLease: tL });
      await rej(d1, 'outcomeUnknown');
      rev = false;
      // A caller cancel or deadline after the archive commit is not lease
      // loss: the live lease lets the companion arms write finish.
      const e2 = { signal: ac.signal, checkLease: sL };
      const d2 = await st.disarm({ ...W, targetId: 't2' }, e2);
      expect(d2).toMatchObject({ disarmed: true });
      const [ar, ls] = await Promise.all([readFile(aF, 'utf8'), st.list(W)]);
      expect(ar.includes(k('t1', H1)) && ar.includes(k('t2', H2))).toBe(true);
      expect(ls.arms.map((x) => x.targetId)).toEqual(['t1']);
    }, opt);
  });

  it('reports outcomeUnknown when a write fails after its rename', async () => {
    let failSync = false;
    const opt = (): Dep => ({
      openDirectory: async (d, fl) => {
        const h = await open(d, fl);
        return {
          stat: (o) => h.stat(o),
          sync: () =>
            failSync
              ? Promise.reject(Object.assign(new Error('io'), { code: 'EIO' }))
              : h.sync(),
          close: () => h.close(),
        };
      },
    });
    await withS(async (st, aF, f) => {
      await st.set({ mode: 'replace-workspace', ...W, arms: [m('t1', H1)] });
      failSync = true;
      // Archive rename lands, then its directory sync fails.
      const d = st.disarm({ ...W, targetId: 't1' });
      await rej(d, 'outcomeUnknown');
      await rej(st.disarm({ ...W, targetId: 't1' }), 'unavailable');
      expect(await readFile(aF, 'utf8')).toContain(k('t1', H1));
      // Arms-only write: the rename lands, then the sync fails.
      const up = st.set({ mode: 'upsert', ...W, targetId: 'c1', arm: c('c1') });
      await rej(up, 'outcomeUnknown');
      expect(await readFile(f, 'utf8')).toContain('"c1"');
    }, opt);
  });

  it('restarts a missing cutoff at now and bounds file reads', async () => {
    const NOW = '2026-12-20T00:00:00.000Z';
    await withS(
      async (st, aF, f) => {
        await st.set({
          mode: 'upsert',
          ...W,
          targetId: 't1',
          arm: m('t1', H1),
        });
        await st.disarm({ ...W, targetId: 't1' });
        expect(JSON.parse(await readFile(aF, 'utf8'))).toMatchObject({
          since: NOW,
          handled: [k('t1', H1)],
        });
        await wr(f, { version: 1, arms: [c('x'.repeat(4_096))] });
        await rej(st.list(W), 'failed_precondition');
      },
      (): Dep => ({ nowIso: () => NOW, maxReadBytes: 2_048 }),
    );
  });

  it('keeps a year-0000 leap-day arm', () => {
    const leap = '0000-02-29T00:00:00.000Z';
    expect(autoDeleteCodecs.isAutoDeleteIsoTimestamp(leap)).toBe(true);
    expect(
      autoDeleteCodecs.isAutoDeleteIsoTimestamp(leap.replace('0000', '1900')),
    ).toBe(false);
    const a = { ...c('t1'), armedAt: leap, identity: { createdAt: leap } };
    expect(autoDeleteCodecs.decodeDiskArm(a)).not.toBeNull();
  });

  it('resolveBranch disarm removes minute-resolution v1 arm', async () =>
    withS(async (st, aF, f) => {
      await st.set({ mode: 'upsert', ...W, targetId: 't1', arm: c('t1') });
      const stA = 'awaiting-branch-confirmation';
      const m2 = { ...m('m2', H1), armedAt: MIN, identity: { createdAt: MIN } };
      await wr(f, { version: 1, arms: [c('t1'), { ...m2, state: stA }] });
      const p = { ...W, targetId: 'm2', answer: 'disarm' as const };
      const exp = { status: 'disarmed', previousArm: null };
      expect(await st.resolveBranch(p)).toEqual(exp);
      expect(await readFile(aF, 'utf8')).toContain(`ws-1/m2/${MIN}/${H1}`);
      expect(await readFile(f, 'utf8')).not.toContain('"m2"');
      expect(await st.resolveBranch(p)).toEqual({ status: 'noop' });
    }));
});
