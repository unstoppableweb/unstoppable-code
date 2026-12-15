import type {
  CanopyHandlerContext,
  CanopyStreamSink,
  RuntimeModule,
} from '@canopy/core-runtime';
import { createDaemonApprovalPendingModule } from '@canopy/core-runtime/node/agent/approvals';
import {
  CORE_APPROVAL_PENDING_GRANTS,
  CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_PENDING_QUERY_DEFINITIONS,
  CORE_APPROVAL_PENDING_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreApprovalPendingEventItem,
} from '@canopy/protocol/canopy-core';

/**
 * The production core-daemon approval module behind main's route functions,
 * in-process (CAN-9909). Every call is validated against the wire schemas
 * the transport enforces, with the abort signal kept as a call option, so a
 * malformed payload fails here as it would on the wire. Only the transport is
 * replaced: the broker, its revalidation and its answer checks are the real
 * ones.
 */

type Definitions = Readonly<
  Record<string, { params: { parse(value: unknown): unknown } }>
>;
type ResultDefinitions = Readonly<
  Record<
    string,
    {
      params: { parse(value: unknown): unknown };
      result: { parse(value: unknown): unknown };
    }
  >
>;

/** Active requests one daemon connection admits. */
export const APPROVAL_DAEMON_ACTIVE_REQUESTS = 128;

/** Main's own caller identity on its approval connection. */
const MAIN_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:approval-host',
  authorityId: 'authority-test',
  interfaceKind: 'desktop',
  grants: [
    CORE_APPROVAL_PENDING_GRANTS.host,
    CORE_APPROVAL_PENDING_GRANTS.read,
    CORE_APPROVAL_PENDING_GRANTS.respond,
  ],
};

export interface ApprovalDaemonCall {
  readonly op: string;
  readonly params: unknown;
}

export interface InMemoryApprovalDaemon {
  /** Every call main made, in order, as validated wire params. */
  readonly calls: ApprovalDaemonCall[];
  /** The route module's implementation, for `jest.mock`. */
  readonly route: Record<string, unknown>;
  /** Drops the connection: open calls end and the daemon starts fresh. */
  disconnect(): void;
  /**
   * Runs once before the next answer is dispatched, where the real route
   * waits for its daemon session; tests use it to land a change there.
   */
  beforeNextDispatch(hook: () => void): void;
  /**
   * Holds the next `open` call in flight after it leaves main and before it
   * reaches the broker, so a test can deliver a `revise` or `cancel` first.
   */
  holdNextOpen(): { readonly reached: Promise<void>; release(): void };
}

export function createInMemoryApprovalDaemon(): InMemoryApprovalDaemon {
  let module: RuntimeModule = createDaemonApprovalPendingModule();
  let connection = new AbortController();
  const calls: ApprovalDaemonCall[] = [];
  let nextRequest = 1;
  let dispatchHook: (() => void) | null = null;
  let openGate: {
    notifyReached: () => void;
    released: Promise<void>;
  } | null = null;
  // A connection's active-request capacity (DEFAULT_MAX_ACTIVE_REQUESTS):
  // calls in flight and open streams both hold a slot.
  let active = 0;
  const take = (): void => {
    if (active >= APPROVAL_DAEMON_ACTIVE_REQUESTS) {
      throw new Error('active request capacity exhausted');
    }
    active += 1;
  };

  const context = (signal: AbortSignal): CanopyHandlerContext => ({
    requestId: `request-${nextRequest++}`,
    caller: MAIN_CALLER,
    metadata: {},
    signal,
  });

  const definitionOf = (
    definitions: ResultDefinitions,
    op: string,
  ): ResultDefinitions[string] => {
    const definition = definitions[op];
    if (!definition) throw new Error(`no definition for ${op}`);
    return definition;
  };

  async function call(
    kind: 'queries' | 'instructions',
    op: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const definitions: ResultDefinitions =
      kind === 'queries'
        ? CORE_APPROVAL_PENDING_QUERY_DEFINITIONS
        : CORE_APPROVAL_PENDING_INSTRUCTION_DEFINITIONS;
    const definition = definitionOf(definitions, op);
    const wire = definition.params.parse(params);
    calls.push({ op, params: wire });
    const handler = module.handlers[kind][op];
    if (!handler) throw new Error(`no handler for ${op}`);
    if (signal?.aborted) throw new Error('cancelled');
    take();
    // The call's own abort and a dropped connection both reach the handler.
    const callAbort = new AbortController();
    const forward = (): void => callAbort.abort();
    const current = connection.signal;
    current.addEventListener('abort', forward, { once: true });
    signal?.addEventListener('abort', forward, { once: true });
    try {
      const pending = Promise.resolve(handler(wire, context(callAbort.signal)));
      const result = await (signal
        ? Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              signal.addEventListener(
                'abort',
                () => reject(new Error('cancelled')),
                { once: true },
              );
            }),
          ])
        : pending);
      return definition.result.parse(result);
    } finally {
      active -= 1;
      current.removeEventListener('abort', forward);
      signal?.removeEventListener('abort', forward);
    }
  }

  const streamParams: Definitions = CORE_APPROVAL_PENDING_STREAM_DEFINITIONS;

  async function subscribe(params: {
    projectId: string;
    worktreeId: string;
    chatId: string | null;
    onEvent: (event: CoreApprovalPendingEventItem) => void;
    onEnd?: () => void;
  }): Promise<() => void> {
    const op = 'core.approval.pending.events';
    const { onEvent, onEnd, ...rest } = params;
    const wire = streamParams[op]?.params.parse({ ...rest, cursor: null });
    calls.push({ op, params: wire });
    const handler = module.handlers.streams[op];
    if (!handler) throw new Error(`no handler for ${op}`);
    const item = CORE_APPROVAL_PENDING_STREAM_DEFINITIONS[op].item;
    let open = true;
    const sink: CanopyStreamSink<unknown> = {
      emit: (value) => {
        if (open) onEvent(item.parse(value));
        return null;
      },
      emitAt: () => null,
      end: () => {
        open = false;
      },
      endAt: () => {
        open = false;
      },
    };
    take();
    const streamAbort = new AbortController();
    const cleanup = await handler(wire, context(streamAbort.signal), sink);
    const close = (): void => {
      if (!open) return;
      open = false;
      active -= 1;
      streamAbort.abort();
      cleanup?.();
    };
    connection.signal.addEventListener(
      'abort',
      () => {
        const wasOpen = open;
        close();
        if (wasOpen) onEnd?.();
      },
      { once: true },
    );
    return close;
  }

  const route: Record<string, unknown> = {
    // The host choice also checks the session's manifest (proven peer).
    DAEMON_APPROVAL_PENDING_PLATFORMS: {
      darwin: true,
      linux: true,
      win32: true,
    },
    selectDaemonApprovalPending: (): boolean => true,
    openApprovalInDaemon: async ({
      signal,
      ...params
    }: {
      signal?: AbortSignal;
      [key: string]: unknown;
    }) => {
      const gate = openGate;
      if (gate !== null) {
        openGate = null;
        if (signal?.aborted) throw new Error('cancelled');
        gate.notifyReached();
        await gate.released;
        // Simulate an already-in-flight frame arriving at the broker after a
        // reordered revise/cancel, even if the local signal aborted in transit.
        return call('instructions', 'core.approval.pending.open', params);
      }
      return call('instructions', 'core.approval.pending.open', params, signal);
    },
    cancelApprovalInDaemon: (requestId: string, reason: string) =>
      call('instructions', 'core.approval.pending.cancel', {
        requestId,
        reason,
      }),
    reviseApprovalPolicyInDaemon: (params: unknown) =>
      call('instructions', 'core.approval.pending.revise', params),
    hostReleaseApprovalInDaemon: (
      params: unknown,
      stillEligible?: () => boolean,
    ) => {
      // As the route does once its session is up.
      const hook = dispatchHook;
      dispatchHook = null;
      hook?.();
      if (stillEligible !== undefined && !stillEligible())
        return Promise.reject(new Error('responder no longer eligible'));
      return call('instructions', 'core.approval.pending.hostRelease', params);
    },
    listApprovalsPendingInDaemon: (params: unknown) =>
      call('queries', 'core.approval.pending.list', params),
    respondApprovalInDaemon: (
      params: unknown,
      stillEligible?: () => boolean,
    ) => {
      // As the route does once its session is up.
      const hook = dispatchHook;
      dispatchHook = null;
      hook?.();
      if (stillEligible !== undefined && !stillEligible())
        return Promise.reject(new Error('responder no longer eligible'));
      return call('instructions', 'core.approval.pending.respond', params);
    },
    dismissApprovalInDaemon: (
      params: unknown,
      stillEligible?: () => boolean,
    ) => {
      // As the route does once its session is up.
      const hook = dispatchHook;
      dispatchHook = null;
      hook?.();
      if (stillEligible !== undefined && !stillEligible())
        return Promise.reject(new Error('responder no longer eligible'));
      return call('instructions', 'core.approval.pending.dismiss', params);
    },
    secretInputApprovalInDaemon: (
      params: unknown,
      stillEligible?: () => boolean,
    ) => {
      // As the route does once its session is up.
      const hook = dispatchHook;
      dispatchHook = null;
      hook?.();
      if (stillEligible !== undefined && !stillEligible())
        return Promise.reject(new Error('responder no longer eligible'));
      return call('instructions', 'core.approval.pending.secretInput', params);
    },
    subscribeApprovalEventsFromDaemon: subscribe,
  };

  const daemonHost = {
    kind: 'daemon',
    open: route.openApprovalInDaemon,
    cancel: route.cancelApprovalInDaemon,
    revise: route.reviseApprovalPolicyInDaemon,
    hostRelease: route.hostReleaseApprovalInDaemon,
    list: route.listApprovalsPendingInDaemon,
    respond: route.respondApprovalInDaemon,
    dismiss: route.dismissApprovalInDaemon,
    secretInput: route.secretInputApprovalInDaemon,
    openEvents: route.subscribeApprovalEventsFromDaemon,
  };
  route.DAEMON_APPROVAL_PENDING_HOST = daemonHost;
  route.selectApprovalPendingHost = (): Promise<unknown> =>
    Promise.resolve(daemonHost);

  return {
    calls,
    route,
    beforeNextDispatch(hook: () => void): void {
      dispatchHook = hook;
    },
    holdNextOpen(): { readonly reached: Promise<void>; release(): void } {
      let notifyReached: () => void = () => undefined;
      let release: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => {
        notifyReached = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      openGate = { notifyReached, released };
      return { reached, release };
    },
    disconnect(): void {
      openGate = null;
      connection.abort();
      connection = new AbortController();
      active = 0;
      module = createDaemonApprovalPendingModule();
    },
  };
}

let shared: InMemoryApprovalDaemon | null = null;

/** One daemon per test file, shared by the `jest.mock` factory and the tests. */
export function sharedApprovalDaemon(): InMemoryApprovalDaemon {
  shared ??= createInMemoryApprovalDaemon();
  return shared;
}
