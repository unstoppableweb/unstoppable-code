// CAN-9912: combine, retry and split have two deciders. No desktop host runs
// them, so each answers with the typed refusal its page documents. The
// daemon answers an admitted call sent on main's own session; main answers
// a caller its lifecycle rule refuses, and every call no daemon answered.
// Both must give the same payload, so the answer never depends on where it
// was decided, and a refusal must never run anything.
import { CanopyOperationError } from '@canopy/core-runtime';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { RuntimeModuleHandlers } from '@canopy/core-runtime/kernel/runtime-profile-graph';
import { createCoreCompositionRefusalModule } from '@canopy/core-runtime/node/workspace/composition-refusal-module';
import {
  CORE_COMPOSITION_REFUSAL_OPERATIONS,
  createCoreSourceCompositionHandlers,
  type CoreSourceCompositionHost,
} from '@canopy/core-runtime/node/workspace/source-composition-commands';
import type {
  CanopyCallerDescriptor,
  CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonWorkspaceCompositionRoute,
  DAEMON_WORKSPACE_COMPOSITION_PLATFORMS,
  daemonCompositionRefusalHandlers,
  registerDaemonWorkspaceCompositionRoute,
  type DaemonWorkspaceCompositionClient,
} from '../lib/daemon-workspace-composition-route';

const KEY = '00000000-0000-4000-8000-000000000001';
const META = { idempotencyKey: KEY };

const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'window:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.workspace.write'],
};
const MAIN_SESSION: CanopyCallerDescriptor = {
  ...WINDOW,
  clientInstanceId: 'electron-main:workspace-composition',
};
const RENDERER: CanopyCallerDescriptor = {
  ...WINDOW,
  principalId: 'local-desktop-renderer:1',
};

/** One request of each, as the dispatcher validated it. */
const REQUESTS = {
  combineOption: {
    operation: 'core.workspace.composition.combine',
    params: { optionId: 'option-1', expectedRevision: 1, _meta: META },
  },
  combineWorktree: {
    operation: 'core.workspace.composition.combine',
    params: {
      worktreeId: 'worktree-1',
      addWorkspaceIds: ['workspace-2'],
      expectedRevision: 1,
      moveChats: false,
      _meta: META,
    },
  },
  retry: {
    operation: 'core.workspace.composition.retry',
    params: { operationId: 'operation-1', _meta: META },
  },
  split: {
    operation: 'core.workspace.composition.split',
    params: {
      previewId: 'preview-1',
      expectedWorkspaceRevision: 1,
      approvedDestructiveItems: [],
      _meta: META,
    },
  },
} as const;
type RequestName = keyof typeof REQUESTS;
const NAMES = Object.keys(REQUESTS) as RequestName[];

function context(caller: CanopyCallerDescriptor): CanopyHandlerContext {
  return {
    requestId: 'request-1',
    caller,
    metadata: { idempotencyKey: KEY },
    signal: new AbortController().signal,
  };
}

/** A host whose every lifecycle fails the test: a refusal runs nothing. */
function untouchedHost(): CoreSourceCompositionHost {
  const touched = (): never => {
    throw new Error('A refused composition reached the host.');
  };
  return {
    initializeSourceRepo: touched,
    convertType: touched,
    applySourceChanges: touched,
    promote: touched,
    renameBranch: touched,
  };
}

/** The payload a handler rejected with. */
async function refusalOf(
  run: () => Promise<unknown>,
): Promise<CanopyErrorPayload> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CanopyOperationError) return error.payload;
    throw error;
  }
  throw new Error('The composition was not refused.');
}

type AnyHandler = (
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<unknown>;

function handlerOf(
  handlers: RuntimeModuleHandlers['instructions'],
  operation: string,
): AnyHandler {
  const handler = handlers[operation];
  if (handler === undefined) throw new Error(`No handler for ${operation}.`);
  return (params, ctx) => Promise.resolve(handler(params, ctx));
}

function inProcessHandlers(): ReturnType<
  typeof createCoreSourceCompositionHandlers
> {
  return createCoreSourceCompositionHandlers(untouchedHost());
}

/** The daemon's module, reached as main's session reaches it. */
function daemonClient(
  sent: { operation: string; key: string | undefined }[],
  offered: ReadonlySet<string> = new Set(CORE_COMPOSITION_REFUSAL_OPERATIONS),
): DaemonWorkspaceCompositionClient {
  const module = createCoreCompositionRefusalModule();
  const instruction = (async (
    operation: string,
    params: unknown,
    options?: { metadata?: { idempotencyKey?: string } },
  ): Promise<unknown> => {
    sent.push({ operation, key: options?.metadata?.idempotencyKey });
    return handlerOf(module.handlers.instructions, operation)(
      params,
      context(MAIN_SESSION),
    );
  }) as unknown as DaemonWorkspaceCompositionClient['instruction'];
  return {
    instruction,
    signal: new AbortController().signal,
    manifest: { has: (_kind, operation) => offered.has(operation) },
  };
}

export function registerWorkspaceCompositionRefusalDaemonSuite(): void {
  describe('combine, retry and split on the daemon (CAN-9912)', () => {
    let unregister: (() => void) | undefined;
    afterEach(() => {
      unregister?.();
      unregister = undefined;
    });

    it('serves exactly the three operations, selected on every platform', () => {
      const module = createCoreCompositionRefusalModule();
      expect(Object.keys(module.definitions.instructions).sort()).toEqual(
        [...CORE_COMPOSITION_REFUSAL_OPERATIONS].sort(),
      );
      expect(Object.keys(module.handlers.instructions).sort()).toEqual(
        [...CORE_COMPOSITION_REFUSAL_OPERATIONS].sort(),
      );
      expect(DAEMON_WORKSPACE_COMPOSITION_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it.each(NAMES)(
      '%s: the daemon refuses with the payload main gives',
      async (name) => {
        const { operation, params } = REQUESTS[name];
        const daemon = createCoreCompositionRefusalModule();
        const fromDaemon = await refusalOf(() =>
          handlerOf(daemon.handlers.instructions, operation)(
            params,
            context(MAIN_SESSION),
          ),
        );
        const inProcess = await refusalOf(() =>
          handlerOf(inProcessHandlers(), operation)(params, context(WINDOW)),
        );
        expect(fromDaemon).toEqual(inProcess);
        expect(fromDaemon.kind).not.toBe('permission_denied');
        expect(fromDaemon.retry).toEqual({ kind: 'never' });
      },
    );

    it.each(NAMES)(
      '%s: a caller the lifecycle rule refuses is refused alike on both',
      async (name) => {
        const { operation, params } = REQUESTS[name];
        const daemon = createCoreCompositionRefusalModule();
        const fromDaemon = await refusalOf(() =>
          handlerOf(daemon.handlers.instructions, operation)(
            params,
            context(RENDERER),
          ),
        );
        const inProcess = await refusalOf(() =>
          handlerOf(inProcessHandlers(), operation)(params, context(RENDERER)),
        );
        expect(fromDaemon).toEqual(inProcess);
        expect(fromDaemon.kind).toBe('permission_denied');
        expect(fromDaemon.details).toEqual({ reason: 'caller-refused' });
      },
    );

    it.each(NAMES)(
      "%s: main's dispatcher sends an admitted call with its key and answers the daemon's refusal",
      async (name) => {
        const { operation, params } = REQUESTS[name];
        const sent: { operation: string; key: string | undefined }[] = [];
        const daemonPayload = await refusalOf(() =>
          handlerOf(
            createCoreCompositionRefusalModule().handlers.instructions,
            operation,
          )(params, context(MAIN_SESSION)),
        );
        // A daemon answer main could not have given proves who decided.
        const marked = { ...daemonPayload, message: 'Decided by the daemon.' };
        const client = daemonClient(sent);
        unregister = registerDaemonWorkspaceCompositionRoute(
          createDaemonWorkspaceCompositionRoute({
            platform: 'win32',
            session: () =>
              Promise.resolve({
                ...client,
                instruction: (async (...args: unknown[]) => {
                  try {
                    return await (
                      client.instruction as unknown as (
                        ...a: unknown[]
                      ) => Promise<unknown>
                    )(...args);
                  } catch (error) {
                    if (error instanceof CanopyOperationError)
                      throw new CanopyOperationError(marked);
                    throw error;
                  }
                }) as unknown as DaemonWorkspaceCompositionClient['instruction'],
              }),
            unreachableReason: () => null,
          }),
        );
        const handlers = daemonCompositionRefusalHandlers(inProcessHandlers());
        const payload = await refusalOf(() =>
          handlerOf(handlers, operation)(params, context(WINDOW)),
        );
        expect(sent).toEqual([{ operation, key: KEY }]);
        expect(payload).toEqual(marked);
      },
    );

    it.each(NAMES)(
      '%s: nothing is sent for a refused caller, an unregistered route, an unselected host, a latched or unreachable daemon or an unoffered operation',
      async (name) => {
        const { operation, params } = REQUESTS[name];
        const expected = await refusalOf(() =>
          handlerOf(inProcessHandlers(), operation)(params, context(WINDOW)),
        );
        const sent: { operation: string; key: string | undefined }[] = [];
        const fallbacks: string[] = [];
        const handlers = daemonCompositionRefusalHandlers(inProcessHandlers());
        const call = (
          caller: CanopyCallerDescriptor,
        ): Promise<CanopyErrorPayload> =>
          refusalOf(() =>
            handlerOf(handlers, operation)(params, context(caller)),
          );

        // No route registered.
        expect(await call(WINDOW)).toEqual(expected);

        const routes = [
          {
            platform: null,
            session: (): Promise<DaemonWorkspaceCompositionClient> =>
              Promise.resolve(daemonClient(sent)),
          },
          {
            platform: 'linux' as const,
            reachable: (): boolean => false,
            session: (): Promise<DaemonWorkspaceCompositionClient> =>
              Promise.resolve(daemonClient(sent)),
          },
          {
            platform: 'darwin' as const,
            session: (): Promise<DaemonWorkspaceCompositionClient> =>
              Promise.reject(new Error('connect ECONNREFUSED')),
          },
          {
            platform: 'win32' as const,
            session: (): Promise<DaemonWorkspaceCompositionClient> =>
              Promise.resolve(daemonClient(sent, new Set())),
          },
        ];
        for (const route of routes) {
          unregister?.();
          unregister = registerDaemonWorkspaceCompositionRoute(
            createDaemonWorkspaceCompositionRoute({
              ...route,
              unreachableReason: () => 'connect_timeout',
              onFallback: (reason) => fallbacks.push(reason),
            }),
          );
          expect(await call(WINDOW)).toEqual(expected);
        }
        // A renderer principal never borrows main's session.
        unregister?.();
        unregister = registerDaemonWorkspaceCompositionRoute(
          createDaemonWorkspaceCompositionRoute({
            platform: 'darwin',
            session: (): Promise<DaemonWorkspaceCompositionClient> =>
              Promise.resolve(daemonClient(sent)),
            unreachableReason: () => null,
          }),
        );
        const renderer = await call(RENDERER);
        expect(renderer.kind).toBe('permission_denied');
        expect(sent).toEqual([]);
        expect(fallbacks).toEqual(['connect_timeout']);
      },
    );

    it('a lost answer is refused in process, and a result is never accepted', async () => {
      const { operation, params } = REQUESTS.retry;
      const expected = await refusalOf(() =>
        handlerOf(inProcessHandlers(), operation)(params, context(WINDOW)),
      );
      const handlers = daemonCompositionRefusalHandlers(inProcessHandlers());
      const withInstruction = (
        instruction: () => Promise<unknown>,
      ): (() => void) =>
        registerDaemonWorkspaceCompositionRoute(
          createDaemonWorkspaceCompositionRoute({
            platform: 'linux',
            session: () =>
              Promise.resolve({
                ...daemonClient([]),
                instruction:
                  instruction as unknown as DaemonWorkspaceCompositionClient['instruction'],
              }),
            unreachableReason: () => null,
          }),
        );
      unregister = withInstruction(() =>
        Promise.reject(new Error('socket closed')),
      );
      expect(
        await refusalOf(() =>
          handlerOf(handlers, operation)(params, context(WINDOW)),
        ),
      ).toEqual(expected);
      unregister();
      unregister = withInstruction(() => Promise.resolve({}));
      const unexpected = await refusalOf(() =>
        handlerOf(handlers, operation)(params, context(WINDOW)),
      );
      expect(unexpected.kind).toBe('internal');
      expect(unexpected.retry).toEqual({ kind: 'never' });
    });
  });
}
